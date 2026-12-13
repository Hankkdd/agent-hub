import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { AgentRunInput } from "./types";
import { claudeBinary } from "./claude-docker";
import { validateLocalStorage, type LocalClaudeConfig } from "./local-config";
const exec = promisify(execFile);
const LABEL = "io.agent-hub.local-claude";
const BOOTSTRAP = `const fs=require('node:fs');const {spawnSync}=require('node:child_process');const x=JSON.parse(fs.readFileSync('/run/local-launch.json','utf8'));const env={PATH:process.env.PATH,HOME:'/local-home',CLAUDE_CONFIG_DIR:'/local-home',TMPDIR:'/tmp',LANG:'C.UTF-8',...x.env};const p=spawnSync('/usr/local/bin/claude',x.args,{stdio:'inherit',env});process.exit(p.status??1);`;
function mount(source: string, target = source, readOnly = false): string[] {
  if (![source, target].every(value => path.isAbsolute(value) && !/[,\r\n\0]/.test(value))) throw new Error("Unsafe local container mount");
  return ["--mount", `type=bind,src=${source},dst=${target}${readOnly ? ",readonly" : ""}`];
}
export function localDockerArgs(config: LocalClaudeConfig, input: Pick<AgentRunInput, "cwd" | "readOnly" | "referenceDirs">,
  image: string, launch: string, name: string, common?: string): string[] {
  if (!process.getuid?.()) throw new Error("Local Claude requires a non-root server user");
  const uid = `${process.getuid!()}:${process.getgid!()}`;
  const gitFile = path.join(input.cwd, ".git");
  if (fs.existsSync(gitFile) && fs.lstatSync(gitFile).isSymbolicLink()) throw new Error("Unsafe repository Git metadata");
  const args = ["run", "--rm", "-i", "--init", "--pull=never", "--name", name, "--label", `${LABEL}=${config.owner}`,
    "--user", uid, "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=256", "--memory=4g", "--cpus=2",
    "--log-driver=none", "--network=bridge", "--add-host=host.docker.internal:host-gateway", "--tmpfs", `/tmp:rw,nosuid,size=256m,uid=${process.getuid!()},gid=${process.getgid!()},mode=700`,
    ...mount(input.cwd, input.cwd, !!input.readOnly), ...mount(config.home, "/local-home"),
    ...mount(claudeBinary(), "/usr/local/bin/claude", true), ...mount(launch, "/run/local-launch.json", true), "--workdir", input.cwd];
  // A repository can contain Hub's data directory. Hide it while keeping the isolated home mount.
  for (const directory of new Set([input.cwd, ...(input.referenceDirs ?? [])])) {
    const relative = path.relative(fs.realpathSync(directory), config.dataDir);
    if (!relative) throw new Error("Hub private data cannot be a local workspace or reference");
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      const target = path.resolve(directory, relative);
      if (/[:,\r\n\0]/.test(target)) throw new Error("Unsafe local data mask");
      args.push("--tmpfs", `${target}:ro,nosuid,size=64k,mode=000`);
    }
  }
  if (fs.existsSync(gitFile)) args.push(...mount(gitFile, gitFile, true));
  if (common && common !== gitFile) args.push(...mount(common, common, true));
  for (const reference of new Set(input.referenceDirs ?? [])) {
    if (reference === input.cwd) continue;
    if (!fs.statSync(reference).isDirectory()) throw new Error("Local references must be directories");
    args.push(...mount(fs.realpathSync(reference), path.resolve(reference), true));
  }
  return [...args, "--entrypoint", "node", image, "-e", BOOTSTRAP];
}
export function localModelEnv(config: LocalClaudeConfig, model: string): Record<string, string> {
  return { ANTHROPIC_BASE_URL: config.baseUrl, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: config.apiKey || "local-no-subscription",
    ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(config.maxOutputTokens), CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(config.contextWindow), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_SIMPLE: "1", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", OTEL_SDK_DISABLED: "true" };
}
export class LocalClaudeTurn {
  private containers = new Set<string>();
  private directories = new Set<string>();
  private closing?: Promise<void>;
  constructor(private config: LocalClaudeConfig, private input: AgentRunInput, private image: string, private model: string) {}
  spawn = (options: SpawnOptions): SpawnedProcess => {
    if (this.closing || options.signal.aborted) throw new Error("Local run cancelled");
    validateLocalStorage(this.config);
    const directory = fs.mkdtempSync(path.join(this.config.turns, "turn-"));
    this.directories.add(directory);
    const launch = path.join(directory, "launch.json");
    fs.writeFileSync(launch, JSON.stringify({ args: options.args, env: localModelEnv(this.config, this.model) }), { mode: 0o600, flag: "wx" });
    let common: string | undefined;
    try { common = execFileSync("git", ["-C", this.input.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* Chat may use a non-repository directory. */ }
    const name = `hub-local-claude-${randomUUID()}`;
    this.containers.add(name);
    const args = localDockerArgs(this.config, this.input, this.image, launch, name, common);
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
    // Native stderr can contain endpoint credentials. The adapter exposes bounded, redacted errors.
    child.stderr.resume();
    return child;
  };
  close(): Promise<void> { return this.closing ??= this.dispose(); }
  private async dispose(): Promise<void> {
    for (const name of this.containers) {
      try { await exec("docker", ["rm", "--force", name], { timeout: 10000 }); }
      catch {
        // --rm commonly wins the race; distinguish that from an actually running orphan.
        const { stdout } = await exec("docker", ["ps", "-aq", "--filter", `name=^/${name}$`], { timeout: 10000 });
        if (stdout.trim()) throw new Error("Local container cleanup failed");
      }
    }
    for (const directory of this.directories) fs.rmSync(directory, { recursive: true, force: true });
  }
}
export async function removeLocalOrphans(config: LocalClaudeConfig): Promise<number> {
  validateLocalStorage(config);
  const { stdout } = await exec("docker", ["ps", "-aq", "--filter", `label=${LABEL}=${config.owner}`], { timeout: 10000 });
  const ids = stdout.split(/\s+/).filter(Boolean);
  if (ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error("Invalid local container identity");
  if (ids.length) await exec("docker", ["rm", "--force", ...ids], { timeout: 15000 });
  for (const name of fs.readdirSync(config.turns)) if (/^turn-[A-Za-z0-9_-]+$/.test(name)) fs.rmSync(path.join(config.turns, name), { recursive: true, force: true });
  return ids.length;
}
