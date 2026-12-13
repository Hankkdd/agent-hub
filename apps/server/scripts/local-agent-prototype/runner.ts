import { answerFormat, answerSchema, type AnswerFormat } from "./answers";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { type Config, LocalPrototypeError, VERSIONS, apiProtocol, harnessConfig, verifyVersion } from "./config";
import { checked, container, run, type Command, type ProcessResult } from "./process";
import { FIXTURES, VERIFIER, changedFiles, fixtureIdentity, seedFixture, answerFailure, workspaceFiles, type AnswerFailure, type Fixture } from "./fixtures";
import { parseProtocol } from "./protocol";
import { claudeBinary } from "../../src/agents/claude-docker";
import { syntheticMcp } from "./mcp";
export const TYPESCRIPT_ROOT = path.dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
const LABEL = "io.agent-hub.local-prototype";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export async function privateDirectory(dir: string): Promise<void> {
  let cursor = path.parse(path.resolve(dir)).root;
  for (const part of path.resolve(dir).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    await fs.mkdir(cursor, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const stat = await fs.lstat(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new LocalPrototypeError("UNSAFE_STATE_PATH");
  }
  const stat = await fs.lstat(dir);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new LocalPrototypeError("PRIVATE_DIRECTORY_REQUIRED");
}
function mount(source: string, target: string, readOnly = false): string[] {
  if (![source, target].every(x => path.isAbsolute(x) && !/[,\r\n\0]/.test(x))) throw new LocalPrototypeError("UNSAFE_MOUNT");
  return ["--mount", `type=bind,src=${source},dst=${target}${readOnly ? ",readonly" : ""}`];
}
export function containerArgs(config: Config, root: string, readOnly: boolean, network: "none" | "bridge", verifier = false): string[] {
  const workspace = path.join(root, "work"), common = path.join(root, "repo/.git");
  const uid = process.getuid?.(), gid = process.getgid?.();
  if (uid === undefined || gid === undefined || uid === 0) throw new LocalPrototypeError("NON_ROOT_REQUIRED");
  return ["--pull=never", "--label", `${LABEL}=${digest(path.dirname(root)).slice(0, 24)}`,
    "--user", `${uid}:${gid}`, "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--pids-limit=128", "--memory=2g", "--cpus=2", "--log-driver=none", "--network", network,
    ...(network === "bridge" ? ["--add-host=host.docker.internal:host-gateway"] : []),
    "--tmpfs", `/tmp:rw,nosuid,size=256m,uid=${uid},gid=${gid},mode=700`,
    "--env", "HOME=/home/prototype", "--env", "XDG_CONFIG_HOME=/home/prototype/.config",
    "--env", "XDG_DATA_HOME=/home/prototype/.local/share", "--env", "XDG_CACHE_HOME=/tmp/cache",
    ...(verifier ? [...mount(workspace, "/work", true), ...mount(path.join(root, "verify.mjs"), "/verify.mjs", true), ...mount(TYPESCRIPT_ROOT, "/typescript", true), "--workdir", "/work"]
      : [...mount(workspace, workspace, readOnly), ...mount(path.join(workspace, ".git"), path.join(workspace, ".git"), true),
        ...mount(common, common, true), ...mount(path.join(root, "home"), "/home/prototype"), "--workdir", workspace]),
    ...(config.harness === "claude" && !verifier ? mount(claudeBinary(), "/usr/local/bin/claude", true) : []),
    "--entrypoint", "sleep", config.image, "infinity"];
}
const git = (command: Command, cwd: string, args: string[]) => checked(command, "git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
  "-c", "core.fsmonitor=false", "-c", "user.name=Prototype", "-c", "user.email=prototype@example.invalid", "-C", cwd, ...args]);
export async function prepare(root: string, fixture: Fixture, config: Config, command: Command): Promise<void> {
  const repo = path.join(root, "repo"), workspace = path.join(root, "work"), home = path.join(root, "home");
  await fs.mkdir(repo); await fs.mkdir(home, { mode: 0o700 });
  await git(command, repo, ["init", "-b", "fixture"]);
  await seedFixture(repo, fixture);
  await git(command, repo, ["add", "."]);
  await git(command, repo, ["commit", "-m", "Seed synthetic fixture"]);
  await git(command, repo, ["worktree", "add", "-b", "worker", workspace]);
  await writeHarness(root, config, fixture.readOnly, undefined, config.harness === "opencode" ? undefined : answerFormat(fixture.id));
  await fs.writeFile(path.join(root, "verify.mjs"), VERIFIER, { mode: 0o600 });
}
async function writeHarness(root: string, config: Config, readOnly: boolean, mcp?: { url: string; token: string }, format?: AnswerFormat): Promise<void> {
  const settings = harnessConfig(config, readOnly, mcp, format), home = path.join(root, "home");
  await fs.writeFile(path.join(home, settings.file), settings.content, { mode: 0o600 });
  for (const [file, content] of Object.entries(settings.files ?? {})) await fs.writeFile(path.join(home, file), content, { mode: 0o600 });
  const env = Object.fromEntries(settings.env.map(value => { const i = value.indexOf("="); return [value.slice(0, i), value.slice(i + 1)]; }));
  if (config.apiKey) env.LOCAL_PROTOTYPE_API_KEY = config.apiKey;
  if (mcp) env.LOCAL_PROTOTYPE_MCP_TOKEN = mcp.token;
  if (config.harness === "claude") env.ANTHROPIC_AUTH_TOKEN = config.apiKey || randomUUID();
  await fs.writeFile(path.join(home, "launch.json"), JSON.stringify({ command: settings.command, env, mcpUrl: mcp?.url, mcpToken: mcp?.token }), { mode: 0o600 });
}
// Keep credentials and endpoint configuration out of Docker argv and discard image-provided logins.
const BOOTSTRAP = `const fs=require('node:fs');const {spawnSync}=require('node:child_process');const x=JSON.parse(fs.readFileSync('/home/prototype/launch.json','utf8'));for(const k of Object.keys(process.env)){if(/^(ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_|OPENCODE_|LOCAL_PROTOTYPE_|OTEL_)/.test(k))delete process.env[k];}Object.assign(process.env,x.env);const r=spawnSync(x.command[0],x.command.slice(1),{stdio:'inherit',env:process.env});process.exit(r.status??1);`;
export interface Report {
  version: 1; evidence: "live"; apiProtocol: ReturnType<typeof apiProtocol>; harness: Config["harness"]; harnessVersion: string; imageDigest: string;
  answerTransport: "text" | "claude_structured_output" | "codex_text_adapter"; answerSchemaHash: string | null;
  modelHash: string; context: number; output: number; fixture: string; fixtureHash: string;
  outcome: "passed" | "failed" | "blocked" | "cancelled"; failure: string | null;
  durationMs: number; turns: number | null; tools: number | null; toolErrors: number | null; diagnosticItems: number | null;
  observations: ReturnType<typeof parseProtocol>["observations"];
  accounting: "unverified_observations_not_totals"; costUsd: null; validationExitCode: number | null;
  validationFailure: AnswerFailure | "MCP_READ_MISSING" | "VERIFIER_FAILED" | null;
  changedFiles: number | null; mcpReadCalls: number | null; cleanup: "passed" | "failed";
}
export async function runFixture(config: Config, fixture: Fixture, root: string, signal: AbortSignal, command: Command = run): Promise<Report> {
  const started = Date.now();
  // OpenCode's native schema contract has not been evaluated; it retains strict text grading.
  const format = config.harness === "opencode" ? undefined : answerFormat(fixture.id);
  const report: Report = { version: 1, evidence: "live", apiProtocol: apiProtocol(config.harness), harness: config.harness, harnessVersion: VERSIONS[config.harness],
    answerTransport: format ? config.harness === "claude" ? "claude_structured_output" : "codex_text_adapter" : "text",
    answerSchemaHash: format ? digest(JSON.stringify(answerSchema(format))) : null,
    imageDigest: config.image.slice(config.image.indexOf("sha256:")), modelHash: digest(config.model), context: config.context, output: config.output,
    fixture: fixture.id, fixtureHash: fixtureIdentity(fixture), outcome: "blocked", failure: null, durationMs: 0,
    turns: null, tools: null, toolErrors: null, diagnosticItems: null, observations: [], accounting: "unverified_observations_not_totals", costUsd: null,
    validationExitCode: null, validationFailure: null, changedFiles: null, mcpReadCalls: null, cleanup: "passed" };
  let mcp: Awaited<ReturnType<typeof syntheticMcp>> | undefined;
  try {
    await prepare(root, fixture, config, command);
    if (fixture.id === "diagnosis") {
      mcp = await syntheticMcp(path.join(root, "work"));
      await writeHarness(root, config, fixture.readOnly, mcp, format);
    }
    const workspace = path.join(root, "work"), before = await workspaceFiles(workspace);
    const name = `hub-local-prototype-${randomUUID()}`;
    let result!: ProcessResult;
    await container(command, name, containerArgs(config, root, fixture.readOnly, "bridge"), async () => {
      const version = await checked(command, "docker", ["exec", name, config.harness, "--version"], { signal });
      verifyVersion(config.harness, version.stdout);
      result = await command("docker", ["exec", "-i", name, "node", "-e", BOOTSTRAP], { signal, timeoutMs: config.timeoutMs, input: fixture.prompt });
    }, signal);
    if (mcp) { report.mcpReadCalls = mcp.reads(); mcp.close(); mcp = undefined; }
    if (result.failure || result.exitCode !== 0) {
      report.outcome = result.failure === "cancelled" ? "cancelled" : "failed";
      report.failure = result.failure?.toUpperCase() ?? "HARNESS_FAILED";
      // A failed process can still have useful bounded numeric observations, but never success.
      try { const parsed = parseProtocol(config.harness, result.stdout, config.model, format); Object.assign(report, { turns: parsed.turns, tools: parsed.tools, toolErrors: parsed.toolErrors, diagnosticItems: parsed.diagnosticItems, observations: parsed.observations }); } catch { /* Partial output remains unverified. */ }
      return report;
    }
    const parsed = parseProtocol(config.harness, result.stdout, config.model, format);
    Object.assign(report, { turns: parsed.turns, tools: parsed.tools, toolErrors: parsed.toolErrors, diagnosticItems: parsed.diagnosticItems, observations: parsed.observations });
    const changed = changedFiles(before, await workspaceFiles(workspace));
    report.changedFiles = changed.length;
    if (changed.some(name => !fixture.allowed.includes(name))) throw new LocalPrototypeError("OUT_OF_SCOPE_CHANGE");
    if (fixture.readOnly) {
      report.validationFailure = answerFailure(fixture.id, parsed.answer);
      if (!report.validationFailure && fixture.id === "diagnosis" && (report.mcpReadCalls ?? 0) <= 0) report.validationFailure = "MCP_READ_MISSING";
      report.validationExitCode = report.validationFailure ? 1 : 0;
    } else {
      const verifyName = `hub-local-prototype-verify-${randomUUID()}`;
      await container(command, verifyName, containerArgs(config, root, true, "none", true), async () => {
        const validation = await command("docker", ["exec", verifyName, "node", "/verify.mjs", fixture.id], { signal, timeoutMs: 45000, maxBytes: 65536 });
        report.validationExitCode = validation.failure ? null : validation.exitCode;
        if (validation.exitCode !== 0 && !validation.failure) report.validationFailure = "VERIFIER_FAILED";
        if (validation.failure) throw new LocalPrototypeError(`VALIDATION_${validation.failure.toUpperCase()}`);
        if (validation.exitCode === 0 && validation.stdout.trim() !== "VERIFIED") throw new LocalPrototypeError("INVALID_VERIFIER_RESULT");
      }, signal);
    }
    report.outcome = report.validationExitCode === 0 ? "passed" : "failed";
    if (report.outcome === "failed") report.failure = "VALIDATION_FAILED";
  } catch (error) {
    report.outcome = signal.aborted ? "cancelled" : "failed";
    report.failure = error instanceof LocalPrototypeError ? error.code : "LOCAL_PREREQUISITE_FAILED";
  } finally {
    if (mcp) { report.mcpReadCalls = mcp.reads(); mcp.close(); }
    report.durationMs = Date.now() - started;
    // Check actual remaining ownership even when docker run/rm had an ambiguous outcome.
    try { await cleanup(command, path.dirname(root)); }
    catch { report.cleanup = "failed"; report.outcome = "blocked"; report.failure = "CLEANUP_FAILED"; }
  }
  return report;
}
export async function cleanup(command: Command, state: string): Promise<void> {
  const found = await checked(command, "docker", ["ps", "-aq", "--filter", `label=${LABEL}=${digest(state).slice(0, 24)}`]);
  for (const id of found.stdout.split(/\s+/).filter(Boolean)) {
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new LocalPrototypeError("INVALID_CONTAINER_ID");
    await checked(command, "docker", ["rm", "--force", id], { timeoutMs: 10000 });
  }
}
export async function withState<T>(dataRoot: string, action: (state: string) => Promise<T>): Promise<T> {
  const state = path.resolve(dataRoot, "local-agent-prototype");
  await privateDirectory(state);
  const lock = path.join(state, "runner.lock");
  try { await fs.mkdir(lock, { mode: 0o700 }); } catch { throw new LocalPrototypeError("STATE_LOCKED"); }
  await fs.writeFile(path.join(lock, "pid"), String(process.pid), { mode: 0o600, flag: "wx" });
  try { return await action(state); } finally { await fs.unlink(path.join(lock, "pid")); await fs.rmdir(lock); }
}
export async function benchmark(config: Config, dataRoot: string, signal: AbortSignal, cases = FIXTURES, command: Command = run): Promise<Report[]> {
  return withState(dataRoot, async state => {
    await cleanup(command, state);
    const reports: Report[] = [];
    for (const fixture of cases) {
      if (signal.aborted) break;
      let attempt = 1;
      while (await fs.lstat(path.join(state, `attempt-${attempt}.json`)).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false; })) attempt++;
      if (attempt > config.maxRuns) throw new LocalPrototypeError("RUN_BUDGET_EXHAUSTED");
      // Charge BEFORE setup/dispatch. A crash or missing report never refunds the attempt.
      const receipt = path.join(state, `attempt-${attempt}.json`);
      await fs.writeFile(receipt, JSON.stringify({ version: 1, status: "attempted", harness: config.harness, fixture: fixture.id }), { mode: 0o600, flag: "wx" });
      const root = await fs.mkdtemp(path.join(state, "run-"));
      const report = await runFixture(config, fixture, root, signal, command);
      reports.push(report);
      await fs.writeFile(path.join(state, `report-${attempt}.json`), JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await fs.writeFile(path.join(state, `report-${attempt}.md`), markdown(report), { mode: 0o600, flag: "wx" });
      if (report.cleanup === "failed") break;
      await fs.rm(root, { recursive: true, force: true });
    }
    return reports;
  });
}
export function markdown(report: Report): string {
  return `# Local harness prototype\n\nHarness: ${report.harness} ${report.harnessVersion}\n\nFixture: ${report.fixture}\n\nOutcome: ${report.outcome}\n\nFailure: ${report.failure ?? "none"}\n\nValidation exit: ${report.validationExitCode ?? "unknown"}\n\nDuration: ${report.durationMs} ms\n\nTokens are unverified producer observations, not additive totals. Cost and cloud quota savings are unknown.\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
}

export async function recoverLock(dataRoot: string): Promise<void> {
  const state = path.resolve(dataRoot, "local-agent-prototype");
  await privateDirectory(state);
  const lock = path.join(state, "runner.lock");
  let pid: number;
  try {
    const stat = await fs.lstat(path.join(lock, "pid"));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32) throw new LocalPrototypeError("STATE_LOCKED");
    pid = Number(await fs.readFile(path.join(lock, "pid"), "utf8"));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && !await fs.lstat(lock).then(() => true, () => false)) return; throw new LocalPrototypeError("STATE_LOCKED"); }
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new LocalPrototypeError("STATE_LOCKED");
  try { process.kill(pid, 0); throw new LocalPrototypeError("STATE_LOCKED"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new LocalPrototypeError("STATE_LOCKED"); }
  await fs.unlink(path.join(lock, "pid")); await fs.rmdir(lock);
}
