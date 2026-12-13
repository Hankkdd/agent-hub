import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OUTPUT_FORMAT_INSTRUCTIONS, apiBase, apiProtocol, harnessConfig, readConfig, verifyVersion, type Config, type Harness } from "../scripts/local-agent-prototype/config";
import { containerArgs, runFixture } from "../scripts/local-agent-prototype/runner";
import { FIXTURES } from "../scripts/local-agent-prototype/fixtures";
import { parseProtocol } from "../scripts/local-agent-prototype/protocol";
import { run, type Command } from "../scripts/local-agent-prototype/process";
const env = { AGENT_HUB_LOCAL_HARNESS: "claude", AGENT_HUB_LOCAL_IMAGE: `sha256:${"a".repeat(64)}`,
  AGENT_HUB_LOCAL_BASE_URL: "https://inference.example.invalid/v1", AGENT_HUB_LOCAL_MODEL: "qwen-fixture" };
const config = (harness: Harness = "claude"): Config => readConfig({ ...env, AGENT_HUB_LOCAL_HARNESS: harness });
const encode = (...events: unknown[]) => events.map(x => JSON.stringify(x)).join("\n");
const init = { type: "system", subtype: "init", session_id: "synthetic", model: "qwen-fixture" };
const result = { type: "result", subtype: "success", session_id: "synthetic", is_error: false, num_turns: 2,
  permission_denials: [], result: "fixture", usage: { input_tokens: 0, output_tokens: 8, cache_read_input_tokens: 0 } };
const assistant = (id: string, content: unknown[], uuid?: string) => ({ type: "assistant", session_id: "synthetic", uuid, parent_tool_use_id: null, message: { id, content } });
const user = (id: string, isError = false) => ({ type: "user", session_id: "synthetic", parent_tool_use_id: null,
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "synthetic" }] } });
const tool = { type: "tool_use", id: "tool", name: "Read", input: { file_path: "synthetic" } };
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function temporary() { const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-claude-test-")); roots.push(root); return root; }

describe("Claude Code and Codex Qwen configurations", () => {
  it("accepts Claude as an explicitly selected, pinned experimental harness", () => {
    expect(config().harness).toBe("claude");
    expect(apiProtocol("claude")).toBe("anthropic_messages");
    expect(apiProtocol("codex")).toBe("openai_responses");
    expect(apiProtocol("opencode")).toBe("openai_chat_completions");
    expect(() => verifyVersion("claude", "2.1.296 (Claude Code)\n")).not.toThrow();
    expect(() => verifyVersion("claude", "2.1.270 (Claude Code)")).toThrow("VERSION_MISMATCH");
    expect(() => verifyVersion("claude", "codex-cli 2.1.296")).toThrow("VERSION_MISMATCH");
  });
  it("maps the same service root or /v1 base to the correct API, preserving gateway prefixes", () => {
    for (const suffix of ["", "/", "/v1", "/v1/"]) {
      const baseUrl = `https://inference.example.invalid/gateway${suffix}`;
      expect(apiBase({ harness: "claude", baseUrl })).toBe("https://inference.example.invalid/gateway");
      expect(apiBase({ harness: "codex", baseUrl })).toBe("https://inference.example.invalid/gateway/v1");
      expect(apiBase({ harness: "opencode", baseUrl })).toBe("https://inference.example.invalid/gateway/v1");
    }
    expect(apiBase({ harness: "claude", baseUrl: "https://inference.example.invalid/v1" })).toBe("https://inference.example.invalid");
  });
  it("routes all Claude model tiers to Qwen, with no inherited settings or subscription credentials", () => {
    const c = { ...config(), apiKey: "synthetic-private-key" };
    const settings = harnessConfig(c, false);
    const parsed = JSON.parse(settings.content);
    expect(parsed.disableAllHooks).toBe(true);
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe("https://inference.example.invalid");
    for (const key of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) expect(parsed.env[key]).toBe("qwen-fixture");
    expect(settings.env).toContain("ANTHROPIC_API_KEY=");
    expect(settings.env).toContain("CLAUDE_CONFIG_DIR=/home/prototype/.claude");
    expect(settings.env).toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1");
    expect(settings.command[settings.command.indexOf("--setting-sources") + 1]).toBe("");
    expect(settings.command).toContain("--strict-mcp-config");
    expect(settings.command).toContain("--no-session-persistence");
    expect(settings.command).not.toContain("--dangerously-skip-permissions");
    expect(JSON.stringify(settings)).not.toContain("synthetic-private-key");
    expect(JSON.parse(settings.files!["prototype-mcp.json"]!).mcpServers).toEqual({});
  });
  it("restricts readonly tools, grants only the synthetic MCP read, and keeps Codex on Responses", () => {
    const readonly = harnessConfig(config(), true, { url: "http://tools.example.invalid/mcp" });
    expect(readonly.command[readonly.command.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    expect(readonly.command[readonly.command.indexOf("--allowedTools") + 1]).toContain("mcp__agenthub__list_findings");
    expect(readonly.command).toContain("mcp__agenthub__record_finding");
    expect(JSON.parse(readonly.files!["prototype-mcp.json"]!).mcpServers.agenthub.headers.Authorization).toBe("Bearer ${LOCAL_PROTOTYPE_MCP_TOKEN}");
    const codex = harnessConfig({ ...config("codex"), baseUrl: "https://inference.example.invalid" }, false);
    expect(codex.content).toContain('base_url = "https://inference.example.invalid/v1"');
    expect(codex.content).toContain('wire_api = "responses"');
    expect(codex.content).toContain('requires_openai_auth = false');
    expect(codex.content).toContain('web_search = "disabled"');
    expect(codex.content).toContain('multi_agent = false');
    expect(codex.content).toContain('goals = false');
  });
  it("sets the same native final-answer contract without changing fixture prompts or grading", () => {
    const claude = harnessConfig(config(), true);
    const prompt = claude.command[claude.command.indexOf("--system-prompt") + 1]!;
    expect(prompt).toContain(OUTPUT_FORMAT_INSTRUCTIONS);
    const codex = harnessConfig(config("codex"), true);
    const line = codex.content.split("\n").find(value => value.startsWith("developer_instructions = "))!;
    expect(JSON.parse(line.slice("developer_instructions = ".length))).toBe(prompt);
    const open = JSON.parse(harnessConfig(config("opencode"), true).content);
    expect(open.agent.prototype.prompt).toBe(prompt);
    expect(prompt).toContain("one bare JSON value");
    expect(prompt).toContain("Never bold, backtick, or fence these markers");
    expect(prompt).not.toContain("port_mismatch");
    expect(prompt).not.toContain("CHANGES_REQUESTED");
  });
  it("mounts only the pinned Claude executable read-only and excludes it from verification containers", () => {
    const args = containerArgs(config(), "/tmp/fixture/run", true, "none").join(" ");
    expect(args).toContain("dst=/usr/local/bin/claude,readonly");
    expect(args).not.toContain(".credentials.json");
    const verify = containerArgs(config(), "/tmp/fixture/run", true, "none", true).join(" ");
    expect(verify).not.toContain("dst=/usr/local/bin/claude");
    expect(verify).not.toContain("dst=/home/prototype");
  });
});

describe("Claude stream-json protocol", () => {
  it("uses the terminal result, preserves unknown counters, and retains zero separately", () => {
    const parsed = parseProtocol("claude", encode({ type: "system", subtype: "ui_invalidate" }, init,
      assistant("message", [{ type: "text", text: "partial" }]), result), "qwen-fixture");
    expect(parsed).toMatchObject({ answer: "fixture", turns: 2, tools: 0, toolErrors: 0 });
    expect(parsed.observations).toEqual([{ scope: "run_unverified", counters: { input: 0, output: 8, cachedInput: 0, reasoningOutput: null } }]);
    expect(parseProtocol("claude", encode(init, { ...result, usage: undefined })).observations[0]!.counters.input).toBeNull();
  });
  it("accepts native thinking progress without treating estimates as usage or completion", () => {
    const progress = { type: "system", subtype: "thinking_tokens", session_id: "synthetic", uuid: "progress", estimated_tokens: 100, estimated_tokens_delta: 3 };
    const baseline = parseProtocol("claude", encode(init, result));
    expect(parseProtocol("claude", encode(init, progress, result))).toEqual(baseline);
    expect(() => parseProtocol("claude", encode(init, progress))).toThrow("INCOMPLETE_RESULT");
    expect(() => parseProtocol("claude", encode(progress, init, result))).toThrow("MISSING_INIT");
    expect(() => parseProtocol("claude", encode(init, { ...progress, session_id: "other" }, result))).toThrow("SESSION_MISMATCH");
    expect(() => parseProtocol("claude", encode(init, { ...progress, parent_tool_use_id: "nested" }, result))).toThrow("NESTED_AGENT_UNSUPPORTED");
    expect(() => parseProtocol("claude", encode(init, progress, progress, result))).toThrow("DUPLICATE_ITEM");
    for (const invalid of [undefined, -1, 1.5, "3"]) {
      expect(() => parseProtocol("claude", encode(init, { ...progress, estimated_tokens: invalid }, result))).toThrow("MALFORMED_PROTOCOL");
      expect(() => parseProtocol("claude", encode(init, { ...progress, estimated_tokens_delta: invalid }, result))).toThrow("MALFORMED_PROTOCOL");
    }
    expect(() => parseProtocol("claude", encode(init, { ...progress, subtype: "unknown" }, result))).toThrow("PROVIDER_OR_PROTOCOL_ERROR");
  });
  it("handles split assistant blocks sharing a message ID and pairs tool results exactly once", () => {
    const parsed = parseProtocol("claude", encode(init, assistant("message", [{ type: "text", text: "inspecting" }], "frame-1"),
      assistant("message", [tool], "frame-2"), user("tool", true), result));
    expect(parsed).toMatchObject({ tools: 1, toolErrors: 1 });
    expect(() => parseProtocol("claude", encode(init, assistant("message", [tool]), result))).toThrow("INCOMPLETE_TOOL");
    expect(() => parseProtocol("claude", encode(init, user("missing"), result))).toThrow("UNMATCHED_TOOL_RESULT");
    expect(() => parseProtocol("claude", encode(init, assistant("message", [tool]), user("tool"), user("tool"), result))).toThrow("UNMATCHED_TOOL_RESULT");
  });
  it("rejects provider errors, turn exhaustion, denial, changed sessions/models and nested agents", () => {
    const cases = [encode(init, { ...result, subtype: "error_max_turns", is_error: true }),
      encode(init, { ...result, is_error: true }), encode(init, { ...result, permission_denials: [{ tool_name: "Bash" }] }),
      encode(init, { ...result, session_id: "other" }), encode(init, { ...assistant("message", []), error: "authentication_failed" }),
      encode(init, { ...assistant("message", []), parent_tool_use_id: "nested" }), encode(result), encode(init), encode(init, result, result), "secret raw error"];
    for (const raw of cases) expect(() => parseProtocol("claude", raw, "qwen-fixture")).toThrow(/^[A-Z_]+$/);
    expect(() => parseProtocol("claude", encode({ ...init, model: "cloud-fallback" }, result), "qwen-fixture")).toThrow("MODEL_MISMATCH");
  });
  it("rejects conflicting tool IDs and duplicate emitted frames", () => {
    expect(() => parseProtocol("claude", encode(init, assistant("m1", [tool]), assistant("m2", [{ ...tool, name: "Bash" }]), result))).toThrow("CONFLICTING_TOOL");
    expect(() => parseProtocol("claude", encode(init, assistant("m1", [], "duplicate"), assistant("m2", [], "duplicate"), result))).toThrow("DUPLICATE_ITEM");
  });
});

describe("same Qwen fixture through Claude Code and Codex", () => {
  it("shares fixture acceptance while isolating launch credentials and reporting distinct wire protocols", async () => {
    const reports = [];
    for (const harness of ["claude", "codex"] as const) {
      const root = await temporary();
      const secret = "synthetic-private-key";
      const c = { ...config(harness), apiKey: secret };
      const command: Command = async (bin, args, opts) => {
        if (bin !== "docker") return run(bin, args, opts);
        expect(JSON.stringify(args)).not.toContain(secret);
        expect(JSON.stringify(args)).not.toContain("inference.example.invalid");
        const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0, failure: null });
        if (args.includes("--version")) return ok(harness === "claude" ? "2.1.296 (Claude Code)" : "codex-cli 0.162.1");
        if (args[0] === "exec" && args.includes("-i")) {
          const launch = JSON.parse(await fs.readFile(path.join(root, "home/launch.json"), "utf8"));
          expect(launch.env.LOCAL_PROTOTYPE_API_KEY).toBe(secret);
          if (harness === "claude") {
            expect(launch.env.ANTHROPIC_AUTH_TOKEN).toBe(secret);
            expect(launch.env.ANTHROPIC_API_KEY).toBe("");
            expect(JSON.parse(await fs.readFile(path.join(root, "home/prototype-mcp.json"), "utf8")).mcpServers.agenthub).toBeTruthy();
          }
          const url = new URL(launch.mcpUrl); url.hostname = "127.0.0.1";
          const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${launch.mcpToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_findings", arguments: {} } }) });
          expect(response.status).toBe(200); await response.text();
          const answer = JSON.stringify({ rootCause: "port_mismatch", evidence: ["evidence/proxy.json", "evidence/app.log"] });
          return ok(harness === "claude" ? encode(init, { ...result, result: answer, structured_output: JSON.parse(answer) }) : encode({ type: "thread.started", thread_id: "synthetic" },
            { type: "turn.started" }, { type: "item.completed", item: { id: "answer", type: "agent_message", text: answer } }, { type: "turn.completed", usage: {} }));
        }
        return ok();
      };
      const report = await runFixture(c, FIXTURES[3]!, root, new AbortController().signal, command);
      expect(report).toMatchObject({ outcome: "passed", validationExitCode: 0, mcpReadCalls: 1, cleanup: "passed", costUsd: null });
      expect(JSON.stringify(report)).not.toContain(secret);
      reports.push(report);
    }
    expect(reports[0]!.fixtureHash).toBe(reports[1]!.fixtureHash);
    expect(reports.map(x => x.apiProtocol)).toEqual(["anthropic_messages", "openai_responses"]);
  });
});

describe("Codex diagnostic items with local model metadata", () => {
  it("retains diagnostic counts without turning a successful local run into an unsupported protocol error", () => {
    const stream = encode({ type: "thread.started", thread_id: "synthetic" },
      { type: "item.completed", item: { id: "diagnostic", type: "error", message: "synthetic metadata warning" } },
      { type: "turn.started" }, { type: "turn.completed", usage: {} });
    expect(parseProtocol("codex", stream)).toMatchObject({ turns: 1, tools: 0, diagnosticItems: 1 });
    expect(() => parseProtocol("codex", encode({ type: "thread.started", thread_id: "synthetic" },
      { type: "item.completed", item: { id: "diagnostic", type: "error", message: "synthetic failure" } }))).toThrow("INCOMPLETE_RESULT");
  });
});
