import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localClaudeConfig, localRedactor, validateLocalStorage } from "../src/agents/local-config";
import { localDockerArgs, localModelEnv } from "../src/agents/local-claude-docker";
const roots: string[] = [];
const root = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-claude-config-")); roots.push(dir); return dir; };
const env = { AGENT_HUB_LOCAL_ENABLED: "1", AGENT_HUB_LOCAL_BASE_URL: "http://inference.example.invalid:8000/v1", AGENT_HUB_LOCAL_MODEL: "fixture/model" };
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
describe("opt-in local provider settings", () => {
  it("stays absent without explicit enablement and ignores leftover prototype settings", () => {
    const data = root();
    expect(localClaudeConfig(data, { ...env, AGENT_HUB_LOCAL_ENABLED: undefined, AGENT_HUB_LOCAL_LIVE: "1" })).toBeUndefined();
    expect(fs.readdirSync(data)).toEqual([]);
  });
  it("normalizes the service root, uses a configured catalogue and creates private endpoint-scoped sessions", () => {
    const data = root(); const config = localClaudeConfig(data, { ...env, AGENT_HUB_LOCAL_MODELS: "fixture/model,other,fixture/model" })!;
    expect(config.baseUrl).toBe("http://inference.example.invalid:8000");
    expect(config.models.map(model => model.id)).toEqual(["fixture/model", "other"]);
    expect(config.concurrency).toBe(1); expect(config.defaultModel).toBe("fixture/model");
    expect(fs.statSync(config.home).mode & 0o077).toBe(0);
    const other = localClaudeConfig(data, { ...env, AGENT_HUB_LOCAL_BASE_URL: "http://other.example.invalid" })!;
    expect(other.home).not.toBe(config.home); expect(other.owner).toBe(config.owner);
    expect(config.home).not.toContain("claude-home");
  });
  it("rejects credential URLs, malformed models/keys and unbounded limits without echoing secrets", () => {
    for (const value of [{ AGENT_HUB_LOCAL_BASE_URL: "https://user:sensitive@inference.example.invalid" }, { AGENT_HUB_LOCAL_MODEL: "$(unsafe)" },
      { AGENT_HUB_LOCAL_API_KEY: "sensitive\nkey" }, { AGENT_HUB_LOCAL_CONCURRENCY: "0" }, { AGENT_HUB_LOCAL_CONCURRENCY: "5" }, { AGENT_HUB_LOCAL_TIMEOUT_MS: "Infinity" }, { AGENT_HUB_LOCAL_CONTEXT: "4096", AGENT_HUB_LOCAL_OUTPUT: "4096" }]) {
      expect(() => localClaudeConfig(root(), { ...env, ...value })).toThrow(/Invalid local provider setting:/);
      try { localClaudeConfig(root(), { ...env, ...value }); } catch (error) { expect(String(error)).not.toContain("sensitive"); }
    }
  });
  it("rejects storage traversal, symlink substitution and shared session permissions", () => {
    const data = root(); const config = localClaudeConfig(data, env)!;
    expect(() => validateLocalStorage({ ...config, home: data })).toThrow();
    fs.rmdirSync(config.home); fs.symlinkSync(root(), config.home);
    expect(() => validateLocalStorage(config)).toThrow();
    fs.unlinkSync(config.home); fs.mkdirSync(config.home, { mode: 0o755 });
    expect(() => validateLocalStorage(config)).toThrow(/private/);
  });
  it("redacts literal and JSON-escaped credentials", () => {
    const key = 'private"key'; const redact = localRedactor([key, "mcp-private"]);
    expect(redact(key + " mcp-private")).toBe("[REDACTED] [REDACTED]");
    expect(JSON.parse(redact(JSON.stringify({ key })))).toEqual({ key: "[REDACTED]" });
  });
});
describe("local Docker containment", () => {
  it("mounts only the local session, executable, scoped workspace and readonly Git/references", () => {
    const data = root(), cwd = path.join(data, "work"), reference = path.join(data, "reference");
    fs.mkdirSync(cwd); fs.mkdirSync(reference); fs.writeFileSync(path.join(cwd, ".git"), "gitdir: unused");
    const config = localClaudeConfig(data, { ...env, AGENT_HUB_LOCAL_API_KEY: "private-key" })!;
    const launch = path.join(config.turns, "launch.json"); const common = path.join(data, "git-common");
    const args = localDockerArgs(config, { cwd, readOnly: true, referenceDirs: [reference] }, "image:fixture", launch, "owned", common);
    expect(args.join(" ")).toContain(`src=${cwd},dst=${cwd},readonly`);
    expect(args.join(" ")).toContain(`src=${cwd}/.git,dst=${cwd}/.git,readonly`);
    expect(args.join(" ")).toContain(`src=${common},dst=${common},readonly`);
    expect(args.join(" ")).toContain(`src=${reference},dst=${reference},readonly`);
    expect(args.join(" ")).toContain("dst=/usr/local/bin/claude,readonly");
    expect(args).toContain("--cap-drop=ALL"); expect(args).toContain("--network=bridge");
    for (const forbidden of ["private-key", config.baseUrl, "docker.sock", "--privileged", "claude-home"]) expect(args.join(" ")).not.toContain(forbidden);
    expect(args.join(" ")).not.toContain(`src=${data},dst=`);
    expect(localDockerArgs(config, { cwd }, "image:fixture", launch, "owned", common).join(" ")).toContain(`src=${cwd},dst=${cwd} `);
    expect(() => localDockerArgs(config, { cwd: "/tmp/unsafe,readonly" }, "image:fixture", launch, "owned")).toThrow(/Unsafe/);
  });
  it("hides Hub private data nested inside a mounted repository and rejects data itself as a workspace", () => {
    const repository = root(); const config = localClaudeConfig(path.join(repository, "data"), env)!;
    const args = localDockerArgs(config, { cwd: repository }, "image:fixture", path.join(config.turns, "launch.json"), "owned");
    expect(args).toContain(`${config.dataDir}:ro,nosuid,size=64k,mode=000`);
    expect(() => localDockerArgs(config, { cwd: config.dataDir }, "image:fixture", path.join(config.turns, "launch.json"), "owned")).toThrow(/private data/);
  });
  it("pins every native model tier and disables subscription discovery and background traffic", () => {
    const config = localClaudeConfig(root(), env)!; const values = localModelEnv(config, "chosen-model");
    expect(values.ANTHROPIC_API_KEY).toBe(""); expect(values.ANTHROPIC_AUTH_TOKEN).toBe("local-no-subscription");
    for (const [name, value] of Object.entries(values)) if (name.includes("MODEL") && !name.includes("CALLS")) expect(value).toBe("chosen-model");
    expect(values.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(values.DISABLE_NON_ESSENTIAL_MODEL_CALLS).toBe("1");
    expect(values.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("32768");
    expect(values.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("4096");
  });
});
