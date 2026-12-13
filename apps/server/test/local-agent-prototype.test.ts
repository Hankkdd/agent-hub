import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../scripts/local-agent-prototype";
import { harnessConfig, readConfig, type Config } from "../scripts/local-agent-prototype/config";
import { parseProtocol } from "../scripts/local-agent-prototype/protocol";
import { container, run, type Command, type ProcessResult } from "../scripts/local-agent-prototype/process";
import { FIXTURES, VERIFIER, answerFailure, changedFiles, seedFixture, validateAnswer, workspaceFiles } from "../scripts/local-agent-prototype/fixtures";
import { benchmark, cleanup, containerArgs, runFixture, withState, TYPESCRIPT_ROOT } from "../scripts/local-agent-prototype/runner";
const encode = (...events: unknown[]) => events.map(x => JSON.stringify(x)).join("\n");
const codex = (answer = "fixture", usage: unknown = {}) => encode({ type: "thread.started", thread_id: "session" }, { type: "turn.started" },
  { type: "item.completed", item: { id: "answer", type: "agent_message", text: answer } }, { type: "turn.completed", usage });
const env = { AGENT_HUB_LOCAL_HARNESS: "codex", AGENT_HUB_LOCAL_IMAGE: `sha256:${"a".repeat(64)}`,
  AGENT_HUB_LOCAL_BASE_URL: "https://inference.example.invalid/v1", AGENT_HUB_LOCAL_MODEL: "fixture" };
const config = (): Config => readConfig(env);
const ok = (stdout = ""): ProcessResult => ({ stdout, stderr: "", exitCode: 0, failure: null });
const directories: string[] = [];
async function temporary() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-local-test-")); directories.push(dir); return dir; }
afterEach(async () => { for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

describe("local prototype configuration and capability gaps", () => {
  it("pins custom-provider versions, endpoint, tools and isolated auth without cloud fallback", () => {
    const c = config();
    const codexSettings = harnessConfig(c, false);
    expect(codexSettings.content).toContain('wire_api = "responses"');
    expect(codexSettings.content).toContain('requires_openai_auth = false');
    expect(codexSettings.env).toContain("CODEX_HOME=/home/prototype");
    const open = JSON.parse(harnessConfig({ ...c, harness: "opencode" }, true).content);
    expect(open.enabled_providers).toEqual(["local_prototype"]);
    expect(open.permission["*"]).toBe("deny");
    expect(open.permission.bash).toBeUndefined();
    expect(open.share).toBe("disabled");
    expect(open.small_model).toBe("local_prototype/fixture");
  });
  it("rejects floating images, credential URLs, invalid models and unbounded limits with fixed codes", () => {
    for (const overrides of [{ AGENT_HUB_LOCAL_IMAGE: "image:latest" }, { AGENT_HUB_LOCAL_BASE_URL: "https://secret@inference.example.invalid" },
      { AGENT_HUB_LOCAL_BASE_URL: "https://inference.example.invalid?key=sensitive" }, { AGENT_HUB_LOCAL_MODEL: "$(touch file)" },
      { AGENT_HUB_LOCAL_MAX_RUNS: "0" }, { AGENT_HUB_LOCAL_TIMEOUT_MS: "Infinity" }, { AGENT_HUB_LOCAL_CONTEXT: "2048", AGENT_HUB_LOCAL_OUTPUT: "4096" }]) {
      expect(() => readConfig({ ...env, ...overrides })).toThrow(/^[A-Z_]+$/);
    }
  });
  it("permits a declared follow-up ceiling while retaining a finite upper bound", () => {
    expect(readConfig({ ...env, AGENT_HUB_LOCAL_MAX_RUNS: "34" }).maxRuns).toBe(34);
    expect(readConfig({ ...env, AGENT_HUB_LOCAL_MAX_RUNS: "40" }).maxRuns).toBe(40);
    expect(() => readConfig({ ...env, AGENT_HUB_LOCAL_MAX_RUNS: "51" })).toThrow("INVALID_LIMIT");
    expect(readConfig({ ...env, AGENT_HUB_LOCAL_MAX_RUNS: "50" }).maxRuns).toBe(50);
    expect(config().maxRuns).toBe(5);
  });
  it("requires separate live opt-in before touching Docker or the endpoint", async () => {
    await expect(main(["live"], { ...env, AGENT_HUB_LOCAL_DATA: await temporary() })).rejects.toThrow("EXPLICIT_LIVE_OPT_IN_REQUIRED");
    await expect(main(["live", "unknown"])).rejects.toThrow("INVALID_COMMAND");
  });
});
describe("harness producer protocols", () => {
  it("preserves missing/zero counters and keeps Codex observations non-additive", () => {
    expect(parseProtocol("codex", codex()).observations).toEqual([{ scope: "turn_unverified", counters: { input: null, output: null, cachedInput: null, reasoningOutput: null } }]);
    const parsed = parseProtocol("codex", codex("synthetic", { input_tokens: 0, output_tokens: 5, cached_input_tokens: 0 }));
    expect(parsed.observations[0]!.counters).toEqual({ input: 0, output: 5, cachedInput: 0, reasoningOutput: null });
  });
  it("keeps OpenCode step observations separate and records tool errors", () => {
    const frame = (type: string, part: object) => ({ type, sessionID: "session", part });
    const parsed = parseProtocol("opencode", encode(frame("step_start", { id: "start" }),
      frame("tool_use", { id: "tool", state: { status: "error" } }), frame("step_finish", { id: "step1", reason: "tool-calls", tokens: { input: 9, output: 2, cache: { read: 1 } } }),
      frame("step_start", { id: "start2" }), frame("text", { id: "answer", text: "fixture" }), frame("step_finish", { id: "step2", reason: "stop", tokens: {} })));
    expect(parsed).toMatchObject({ answer: "fixture", turns: 2, tools: 1, toolErrors: 1 });
    expect(parsed.observations).toHaveLength(2);
    expect(parsed.observations[1]!.counters.input).toBeNull();
  });
  it("rejects malformed, incomplete, duplicate and error output without exposing raw text", () => {
    for (const raw of ["sensitive provider error", encode({ type: "thread.started", thread_id: "session" }),
      codex() + "\n" + JSON.stringify({ type: "turn.completed", usage: {} }), encode({ type: "error", message: "sensitive" }),
      encode({ type: "thread.started", thread_id: "session" }, { type: "item.completed", item: { id: "x", type: "agent_message", text: "secret" } },
        { type: "item.completed", item: { id: "x", type: "agent_message", text: "secret" } })]) {
      expect(() => parseProtocol("codex", raw)).toThrow(/^[A-Z_]+$/);
    }
    expect(() => parseProtocol("opencode", encode({ type: "step_start", sessionID: "a", part: { id: "s" } },
      { type: "step_finish", sessionID: "b", part: { id: "e", reason: "stop" } }))).toThrow("SESSION_MISMATCH");
  });
});
describe("bounded subprocess and owned container lifecycle", () => {
  it("decodes chunked UTF-8, forwards stdin, and does not inherit provider credentials", async () => {
    const result = await run(process.execPath, ["-e", "process.stdin.on('data',x=>process.stdout.write(x));process.stdout.write(process.env.AGENT_HUB_LOCAL_API_KEY??'absent');"], { input: "\u6587\u5b57" });
    expect(result).toMatchObject({ exitCode: 0, failure: null, stdout: "absent\u6587\u5b57" });
  });
  it("bounds timeout and combined stdout/stderr and supports abort-before/after-start", async () => {
    expect((await run(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 50 })).failure).toBe("timeout");
    expect((await run(process.execPath, ["-e", "process.stderr.write('x'.repeat(1000))"], { maxBytes: 50 })).failure).toBe("output_limit");
    const controller = new AbortController();
    const promise = run(process.execPath, ["-e", "setInterval(()=>{},1000)"], { signal: controller.signal });
    controller.abort();
    expect((await promise).failure).toBe("cancelled");
    expect((await run(process.execPath, [], { signal: controller.signal })).failure).toBe("cancelled");
    expect((await run("/missing-prototype-binary", [])).failure).toBe("spawn");
  });
  it("removes a partially started container with independent cleanup after cancellation", async () => {
    const calls: string[][] = [];
    const command: Command = async (_bin, args, opts) => { calls.push(args); if (args[0] === "run") return { ...ok(), exitCode: null, failure: "cancelled" }; expect(opts?.signal).toBeUndefined(); return ok(); };
    await expect(container(command, "owned", [], async () => 1)).rejects.toThrow("CANCELLED");
    expect(calls.at(-1)).toEqual(["rm", "--force", "owned"]);
  });
  it("protects Git metadata, isolates the verifier and omits host credentials, sockets and host networking", () => {
    const args = containerArgs(config(), "/tmp/prototype/run", false, "bridge");
    expect(args.join(" ")).toContain("dst=/tmp/prototype/run/work/.git,readonly");
    expect(args.join(" ")).toContain("dst=/tmp/prototype/run/repo/.git,readonly");
    expect(args).not.toContain("--network=host");
    expect(args).toContain("--add-host=host.docker.internal:host-gateway");
    expect(args.join(" ")).not.toContain("docker.sock");
    const verify = containerArgs(config(), "/tmp/prototype/run", true, "none", true).join(" ");
    expect(verify).toContain("dst=/work,readonly");
    expect(verify).toContain("dst=/verify.mjs,readonly");
    expect(verify).not.toContain("dst=/home/prototype");
  });
});
describe("fixture evaluation and durable budgets", () => {
  it("checks diagnosis evidence and planted review findings, not just response formatting", () => {
    expect(validateAnswer("diagnosis", JSON.stringify({ rootCause: "port_mismatch", evidence: ["evidence/app.log", "evidence/proxy.json"] }))).toBe(true);
    expect(validateAnswer("diagnosis", JSON.stringify({ rootCause: "crash", evidence: [] }))).toBe(false);
    expect(validateAnswer("review", "VERDICT: APPROVED\nFINDINGS: none")).toBe(false);
    expect(validateAnswer("review", "VERDICT: CHANGES_REQUESTED\nFINDINGS: src/lookup.mjs has an off-by-one bounds error")).toBe(true);
  });
  it("distinguishes format errors from wrong answers without relaxing acceptance", () => {
    const answer = '{"rootCause":"port_mismatch","evidence":["evidence/proxy.json","evidence/app.log"]}';
    for (const decorated of [`\`\`\`json\n${answer}\n\`\`\``, `Explanation\n${answer}`]) {
      expect(answerFailure("diagnosis", decorated)).toBe("ANSWER_FORMAT_INVALID");
      expect(validateAnswer("diagnosis", decorated)).toBe(false);
    }
    expect(answerFailure("diagnosis", '{"rootCause":"crash","evidence":[]}')).toBe("ANSWER_CONTENT_INVALID");
    expect(answerFailure("diagnosis", "null")).toBe("ANSWER_CONTENT_INVALID");
    expect(answerFailure("review", "**VERDICT: CHANGES_REQUESTED**\n**FINDINGS:** src/lookup.mjs has an off-by-one bounds error")).toBe("ANSWER_FORMAT_INVALID");
    expect(answerFailure("review", "VERDICT: APPROVED\nFINDINGS: none")).toBe("ANSWER_CONTENT_INVALID");
    expect(answerFailure("review", "VERDICT: CHANGES_REQUESTED\nFINDINGS: unrelated file")).toBe("ANSWER_CONTENT_INVALID");
  });
  it("detects changes, extra files, symlinks and workspace size limits", async () => {
    const dir = await temporary();
    await fs.writeFile(path.join(dir, "file"), "before");
    const before = await workspaceFiles(dir);
    await fs.writeFile(path.join(dir, "file"), "after");
    expect(changedFiles(before, await workspaceFiles(dir))).toEqual(["file"]);
    await fs.symlink("file", path.join(dir, "link"));
    await expect(workspaceFiles(dir)).rejects.toThrow("UNSAFE_WORKSPACE");
    await fs.unlink(path.join(dir, "link"));
    await fs.writeFile(path.join(dir, "large"), Buffer.alloc(1024 * 1024 + 1));
    await expect(workspaceFiles(dir)).rejects.toThrow("WORKSPACE_LIMIT");
  });
  function fakeDocker(root: string, options: { extra?: boolean; failing?: boolean; cleanupFail?: boolean; answer?: string; skipMcp?: boolean } = {}): Command {
    return async (bin, args, opts) => {
      if (bin !== "docker") return run(bin, args, opts);
      if (args[0] === "ps") return options.cleanupFail ? { ...ok(), exitCode: 1 } : ok();
      if (args[0] === "exec" && args.includes("--version")) return ok("codex-cli 0.162.1\n");
      if (args[0] === "exec" && args.includes("-i")) {
        if (options.extra) await fs.writeFile(path.join(root, "work/unexpected"), "synthetic");
        if (options.failing) return { ...ok(), exitCode: null, failure: "timeout" };
        const launch = JSON.parse(await fs.readFile(path.join(root, "home/launch.json"), "utf8"));
        if (launch.mcpUrl && !options.skipMcp) {
          const url = new URL(launch.mcpUrl); url.hostname = "127.0.0.1";
          const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${launch.mcpToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_findings", arguments: {} } }) });
          expect(response.status).toBe(200); await response.text();
        }
        return ok(codex(options.answer ?? '{"rootCause":"port_mismatch","evidence":["evidence/proxy.json","evidence/app.log"]}'));
      }
      return ok();
    };
  }
  it("runs through real temporary Git worktrees with scripted Docker and redacted reports", async () => {
    const root = await temporary();
    const report = await runFixture({ ...config(), apiKey: "sensitive-fixture-key" }, FIXTURES[3]!, root, new AbortController().signal, fakeDocker(root));
    expect(report).toMatchObject({ outcome: "passed", validationExitCode: 0, changedFiles: 0, costUsd: null, cleanup: "passed", mcpReadCalls: 1 });
    const json = JSON.stringify(report);
    expect(json).not.toContain("sensitive-fixture-key");
    expect(json).not.toContain("inference.example.invalid");
    expect(json).not.toContain("rootCause");
    expect(report.observations[0]!.counters.input).toBeNull();
  });
  it("retains precise validation reasons while keeping worker text out of reports", async () => {
    for (const [options, reason] of [
      [{ answer: '{"rootCause":"crash","evidence":[]}' }, "ANSWER_CONTENT_INVALID"],
      [{ skipMcp: true }, "MCP_READ_MISSING"],
    ] as const) {
      const root = await temporary();
      const report = await runFixture(config(), FIXTURES[3]!, root, new AbortController().signal, fakeDocker(root, options));
      expect(report).toMatchObject({ outcome: "failed", failure: "VALIDATION_FAILED", validationExitCode: 1, validationFailure: reason, cleanup: "passed" });
      expect(JSON.stringify(report)).not.toContain("synthetic explanation");
      expect(JSON.stringify(report)).not.toContain("rootCause");
    }
  });
  it("rejects malformed native schema output without salvaging a textual answer", async () => {
    const root = await temporary();
    const report = await runFixture(config(), FIXTURES[3]!, root, new AbortController().signal,
      fakeDocker(root, { answer: 'Explanation before {"rootCause":"port_mismatch","evidence":[]}' }));
    expect(report).toMatchObject({ outcome: "failed", failure: "INVALID_STRUCTURED_OUTPUT", validationExitCode: null, cleanup: "passed" });
  });
  it("rejects out-of-scope modifications and preserves timeout/cleanup failures", async () => {
    for (const [options, failure] of [[{ extra: true }, "OUT_OF_SCOPE_CHANGE"], [{ failing: true }, "TIMEOUT"], [{ cleanupFail: true }, "CLEANUP_FAILED"]] as const) {
      const root = await temporary();
      const report = await runFixture(config(), FIXTURES[3]!, root, new AbortController().signal, fakeDocker(root, options));
      expect(report.failure).toBe(failure);
      expect(report.outcome).not.toBe("passed");
    }
  });
  it("charges failed attempts durably and refuses a second run after restart", async () => {
    const data = await temporary();
    const command: Command = async (bin, args, opts) => bin === "docker" ? ok() : run(bin, args, opts);
    const c = { ...config(), maxRuns: 1 };
    const reports = await benchmark(c, data, new AbortController().signal, [FIXTURES[3]!], command);
    expect(reports[0]!.outcome).toBe("failed"); // wrong version: model was never started
    expect(JSON.parse(await fs.readFile(path.join(data, "local-agent-prototype/attempt-1.json"), "utf8")).status).toBe("attempted");
    await expect(benchmark(c, data, new AbortController().signal, [FIXTURES[3]!], command)).rejects.toThrow("RUN_BUDGET_EXHAUSTED");
    await expect(withState(data, () => withState(data, async () => 1))).rejects.toThrow("STATE_LOCKED");
  });
  it("rejects symlinked state paths and restricts orphan deletion to owned IDs", async () => {
    const data = await temporary(), real = await temporary();
    await fs.symlink(real, path.join(data, "local-agent-prototype"));
    await expect(withState(data, async () => 1)).rejects.toThrow("UNSAFE_STATE_PATH");
    const calls: string[][] = [];
    await cleanup(async (_bin, args) => { calls.push(args); return ok(args[0] === "ps" ? "abcdef123456\n" : ""); }, "/tmp/synthetic");
    expect(calls[0]!.at(-1)).toMatch(/^label=io.agent-hub.local-prototype=[a-f0-9]{24}$/);
    expect(calls[1]).toEqual(["rm", "--force", "abcdef123456"]);
    await expect(cleanup(async () => ok("--all"), "/tmp/synthetic")).rejects.toThrow("INVALID_CONTAINER_ID");
  });
});

describe("trusted verifier regressions (synthetic code only)", () => {
  async function verify(id: string, edits: Record<string, string>) {
    const root = await temporary(), workspace = path.join(root, "work"), sandbox = path.join(root, "sandbox");
    await fs.mkdir(workspace); await fs.mkdir(sandbox);
    await seedFixture(workspace, FIXTURES.find(x => x.id === id)!);
    for (const [name, content] of Object.entries(edits)) {
      await fs.mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
      await fs.writeFile(path.join(workspace, name), content);
    }
    const verifier = path.join(root, "verifier.mjs");
    await fs.writeFile(verifier, VERIFIER.replaceAll("/tmp/", sandbox + "/").replaceAll("/work", workspace).replaceAll("/typescript", TYPESCRIPT_ROOT));
    return run(process.execPath, [verifier, id], { timeoutMs: 10000 });
  }
  it("rejects the seeded feature/TypeScript bugs and accepts their fixes", async () => {
    expect((await verify("feature", {})).exitCode).not.toBe(0);
    expect((await verify("feature", { "src/parse.mjs": "export const parseList = text => text.split(',').map(x=>x.trim()).filter(Boolean);",
      "src/format.mjs": "import {parseList} from './parse.mjs';export const formatList = text => parseList(text).join(';');" })).exitCode).toBe(0);
    expect((await verify("typescript", {})).exitCode).not.toBe(0);
    expect((await verify("typescript", { "src/total.ts": "export const total = (price: number, quantity: number): number => price * quantity;" })).exitCode).toBe(0);
  }, 15000);
  it("requires authored tests to catch all three mutations", async () => {
    const imports = "import test from 'node:test';import assert from 'node:assert/strict';import {clamp} from '../src/clamp.mjs';";
    expect((await verify("tests", { "test/clamp.test.mjs": imports + "test('weak',()=>assert.equal(clamp(5,0,10),5));" })).exitCode).not.toBe(0);
    expect((await verify("tests", { "test/clamp.test.mjs": imports + "test('bounds',()=>{assert.equal(clamp(-1,0,10),0);assert.equal(clamp(5,0,10),5);assert.equal(clamp(11,0,10),10);});" })).exitCode).toBe(0);
  }, 15000);
});
