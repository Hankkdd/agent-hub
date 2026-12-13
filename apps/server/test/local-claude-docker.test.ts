import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localClaudeConfig, type LocalClaudeConfig } from "../src/agents/local-config";
import { LocalClaudeTurn, removeLocalOrphans } from "../src/agents/local-claude-docker";
const docker = vi.hoisted(() => ({ exec: vi.fn(), spawn: vi.fn(), git: vi.fn() }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: docker.exec });
  return { ...actual, execFile, spawn: docker.spawn, execFileSync: docker.git };
});
let root: string, config: LocalClaudeConfig;
beforeEach(() => {
  vi.clearAllMocks(); root = fs.mkdtempSync(path.join(os.tmpdir(), "local-docker-test-"));
  config = localClaudeConfig(root, { AGENT_HUB_LOCAL_ENABLED: "1", AGENT_HUB_LOCAL_BASE_URL: "http://inference.example.invalid", AGENT_HUB_LOCAL_MODEL: "local-model", AGENT_HUB_LOCAL_API_KEY: "local-secret" })!;
  docker.exec.mockResolvedValue({ stdout: "", stderr: "" }); docker.git.mockImplementation(() => { throw new Error("not a git repo"); });
  docker.spawn.mockImplementation(() => ({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), on: vi.fn() }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
it("passes credentials and SDK arguments through private files, retains sessions and removes only its named container", async () => {
  const workspace = path.join(root, "work"); fs.mkdirSync(workspace); fs.writeFileSync(path.join(config.home, "saved-session"), "persisted");
  const turn = new LocalClaudeTurn(config, { cwd: workspace, prompt: "task", signal: new AbortController().signal }, "image:fixture", "local-model");
  turn.spawn({ command: "/sdk/claude", args: ["--mcp-config", '{"token":"mcp-secret"}'], cwd: workspace, env: { ANTHROPIC_API_KEY: "host-cloud-secret" }, signal: new AbortController().signal });
  const argv = docker.spawn.mock.calls[0]![1] as string[];
  expect(JSON.stringify(argv)).not.toContain("local-secret"); expect(JSON.stringify(argv)).not.toContain("mcp-secret"); expect(JSON.stringify(argv)).not.toContain("host-cloud-secret");
  const directory = fs.readdirSync(config.turns)[0]!; const launch = path.join(config.turns, directory, "launch.json");
  expect(fs.statSync(launch).mode & 0o077).toBe(0);
  expect(JSON.parse(fs.readFileSync(launch, "utf8"))).toMatchObject({ env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "local-secret" }, args: ["--mcp-config", '{"token":"mcp-secret"}'] });
  await turn.close(); await turn.close();
  expect(docker.exec).toHaveBeenCalledTimes(1); expect(docker.exec.mock.calls[0]![1]).toEqual(["rm", "--force", expect.stringMatching(/^hub-local-claude-/)]);
  expect(fs.readdirSync(config.turns)).toEqual([]); expect(fs.readFileSync(path.join(config.home, "saved-session"), "utf8")).toBe("persisted");
});
it("checks actual remaining ownership after an ambiguous Docker rm failure", async () => {
  fs.mkdirSync(path.join(root, "work"));
  const turn = new LocalClaudeTurn(config, { cwd: path.join(root, "work"), prompt: "task", signal: new AbortController().signal }, "image:fixture", "local-model");
  turn.spawn({ command: "/sdk/claude", args: [], env: {}, signal: new AbortController().signal });
  docker.exec.mockRejectedValueOnce(new Error("ambiguous removal")).mockResolvedValueOnce({ stdout: "owned-still-running", stderr: "" });
  await expect(turn.close()).rejects.toThrow("cleanup failed");
  expect(docker.exec.mock.calls[1]![1]).toEqual(["ps", "-aq", "--filter", expect.stringMatching(/^name=\^\/hub-local-claude-/)]);
});
it("removes only data-directory-owned orphan IDs and abandoned launch files, not session history", async () => {
  fs.mkdirSync(path.join(config.turns, "turn-old")); fs.writeFileSync(path.join(config.turns, "turn-old/key"), "private");
  fs.writeFileSync(path.join(config.home, "session"), "history");
  docker.exec.mockResolvedValueOnce({ stdout: "abcdef123456\n", stderr: "" });
  expect(await removeLocalOrphans(config)).toBe(1);
  expect(docker.exec.mock.calls[0]![1]).toEqual(["ps", "-aq", "--filter", `label=io.agent-hub.local-claude=${config.owner}`]);
  expect(docker.exec.mock.calls[1]![1]).toEqual(["rm", "--force", "abcdef123456"]);
  expect(fs.readdirSync(config.turns)).toEqual([]); expect(fs.readFileSync(path.join(config.home, "session"), "utf8")).toBe("history");
});
it("refuses malformed orphan identities and cannot spawn after cancellation or cleanup", async () => {
  docker.exec.mockResolvedValueOnce({ stdout: "--all", stderr: "" }); await expect(removeLocalOrphans(config)).rejects.toThrow("identity");
  expect(docker.exec).toHaveBeenCalledTimes(1);
  const turn = new LocalClaudeTurn(config, { cwd: root, prompt: "task", signal: new AbortController().signal }, "image:fixture", "local-model");
  await turn.close();
  expect(() => turn.spawn({ command: "/sdk/claude", args: [], env: {}, signal: new AbortController().signal })).toThrow("cancelled");
  expect(docker.spawn).not.toHaveBeenCalled();
});
