import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, AgentRunInput, AgentAdapter } from "./types";
import { classify, summarizeInput } from "./claude";
import { claudeUsage, packageVersion } from "./usage";
import { ensureImage, imageTag } from "./codex-docker";
import { LocalClaudeTurn, localModelEnv } from "./local-claude-docker";
import { localRedactor, validateLocalStorage, type LocalClaudeConfig } from "./local-config";
import { LOCAL_REVIEW_SCHEMA, localReviewText } from "./local-claude-output";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FORMAT = "Follow the task's machine-readable output format exactly. JSON answers must be bare JSON, without Markdown fences or surrounding prose. Keep VERDICT: and FINDINGS: markers plain and preserve the task's verdict vocabulary. Do not spawn native subagents or run git commit or git push; Agent Hub owns workflow dispatch and Git operations. Follow repository test commands, use installed toolchains and configured caches, and do not download replacement tools or initiate external model calls. When an output schema is configured, return the final result through that schema.";

/** Waiting turns are durable in Hub; this per-process queue only limits concurrent native executions. */
class Slots {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private limit: number) {}
  private reserve(): () => void {
    this.active++;
    let released = false;
    return () => { if (!released) { released = true; this.active--; this.waiting.shift()?.(); } };
  }
  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new Error("Local run cancelled");
    if (this.active < this.limit) return this.reserve();
    const release = await new Promise<() => void>((resolve, reject) => {
      const ready = () => { signal.removeEventListener("abort", abort); resolve(this.reserve()); };
      const abort = () => { this.waiting = this.waiting.filter(item => item !== ready); reject(new Error("Local run cancelled")); };
      this.waiting.push(ready); signal.addEventListener("abort", abort, { once: true });
    });
    if (signal.aborted) { release(); throw new Error("Local run cancelled"); }
    return release;
  }
}
/** Retain a short tail so a credential split across native stream chunks is still redacted. */
class TextRedactor {
  private pending = "";
  constructor(private redact: (value: string) => string, private tail: number) {}
  push(value: string): string {
    this.pending = this.redact(this.pending + value);
    const end = Math.max(0, this.pending.length - this.tail);
    const result = this.pending.slice(0, end); this.pending = this.pending.slice(end); return result;
  }
  flush(): string { const result = this.redact(this.pending); this.pending = ""; return result; }
}
export class LocalClaudeAdapter implements AgentAdapter {
  readonly kind = "local";
  readonly runtime = "docker" as const;
  readonly quotaMode = "none" as const;
  readonly usageProducer = { source: "local.claude.result.modelUsage", version: packageVersion("@anthropic-ai/claude-agent-sdk"), runtimeVersion: packageVersion("@anthropic-ai/claude-agent-sdk", "claudeCodeVersion") };
  private slots: Slots;
  private cleanupFailed = false;
  constructor(private config: LocalClaudeConfig) { this.slots = new Slots(config.concurrency); }
  get defaultModel() { return this.config.defaultModel; }
  async listModels() { return this.config.models.map(model => ({ ...model })); }
  async queryQuota() { return { status: "unavailable" as const, windows: [] }; }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const redact = localRedactor([this.config.apiKey, input.mcp?.token]);
    const text = new TextRedactor(redact, Math.max(this.config.apiKey?.length ?? 0, input.mcp?.token.length ?? 0));
    const ac = new AbortController();
    let turn: LocalClaudeTurn | undefined, release: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const abort = () => { ac.abort(); void turn?.close().catch(() => { this.cleanupFailed = true; }); };
    input.signal.addEventListener("abort", abort, { once: true });
    try {
      if (this.cleanupFailed) throw new Error("Local container cleanup failed; restart the server after checking Docker");
      if (input.images?.length) throw new Error("Local Claude currently supports text only");
      if (input.threadId && !UUID.test(input.threadId)) throw new Error("Invalid local session identity");
      const model = input.model ?? this.config.defaultModel;
      if (!this.config.models.some(choice => choice.id === model)) throw new Error("Local model is not in the configured catalogue");
      release = await this.slots.acquire(input.signal);
      validateLocalStorage(this.config);
      timer = setTimeout(() => { timedOut = true; abort(); }, this.config.timeoutMs);
      const image = input.image ?? imageTag();
      if (!input.image) await ensureImage(image);
      if (input.signal.aborted || ac.signal.aborted) throw new Error("Local run cancelled");
      turn = new LocalClaudeTurn(this.config, { ...input, readOnly: input.readOnly || input.toolsDisabled,
        referenceDirs: input.toolsDisabled ? undefined : input.referenceDirs }, image, model);
      const reviewer = input.role === "reviewer" && !input.toolsDisabled && input.outputSchema === undefined;
      const outputSchema = input.outputSchema ?? (reviewer ? LOCAL_REVIEW_SCHEMA : undefined);
      const tools = input.toolsDisabled ? [] : input.readOnly ? ["Read", "Glob", "Grep"] : ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];
      const options: Options = {
        cwd: input.cwd, resume: input.threadId, model, abortController: ac, includePartialMessages: !reviewer,
        additionalDirectories: input.toolsDisabled ? undefined : input.referenceDirs, settingSources: [], settings: { disableAllHooks: true },
        strictMcpConfig: true, tools, permissionMode: "dontAsk", maxTurns: 32,
        allowedTools: [...tools, ...(outputSchema ? ["StructuredOutput"] : []), ...(!input.toolsDisabled && input.mcp ? ["mcp__agenthub__*"] : [])],
        disallowedTools: ["Agent", "Task", "WebFetch", "WebSearch"],
        mcpServers: !input.toolsDisabled && input.mcp ? { agenthub: { type: "http", url: input.mcp.url, headers: { Authorization: `Bearer ${input.mcp.token}` } } } : {},
        env: localModelEnv(this.config, model), spawnClaudeCodeProcess: turn.spawn,
        ...(outputSchema ? { outputFormat: { type: "json_schema", schema: outputSchema } } : {}),
        systemPrompt: [input.systemPrompt, input.turnContext, FORMAT].filter(Boolean).join("\n\n"),
      };
      const hiddenTools = new Set<string>();
      let session: string | undefined, final: Extract<AgentEvent, { type: "done" }> | undefined;
      const q = query({ prompt: input.prompt, options });
      try {
        for await (const message of q) {
          if (final) throw new Error("Unexpected local event after result");
          if ("parent_tool_use_id" in message && message.parent_tool_use_id) throw new Error("Local delegation is unavailable");
          if (message.type === "system" && message.subtype === "init") {
            if (message.model !== model || !UUID.test(message.session_id) || (input.threadId && input.threadId !== message.session_id)) throw new Error("Local model or session identity changed");
            session = message.session_id;
            yield { type: "thread", threadId: session };
          } else if (message.type === "stream_event" && !reviewer) {
            const event = message.event;
            if (event.type === "content_block_start" && event.content_block.type === "text") {
              const tail = text.flush(); if (tail) yield { type: "text_delta", text: tail };
              yield { type: "text_start" };
            } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
              const chunk = text.push(event.delta.text); if (chunk) yield { type: "text_delta", text: chunk };
            }
          } else if (message.type === "assistant") {
            for (const block of message.message.content) if (block.type === "tool_use") {
              if (block.name === "StructuredOutput") { hiddenTools.add(block.id); continue; }
              yield { type: "tool_start", callId: redact(block.id), name: redact(block.name), input: redact(summarizeInput(block.name, block.input)), sideEffect: classify(block.name, block.input) };
            }
          } else if (message.type === "user" && Array.isArray(message.message.content)) {
            for (const block of message.message.content) if (block.type === "tool_result") {
              if (hiddenTools.has(block.tool_use_id)) continue;
              const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
              yield { type: "tool_end", callId: redact(block.tool_use_id), output: redact(content).slice(0, 8000), isError: !!block.is_error };
            }
          } else if (message.type === "result") {
            if (!session || message.session_id !== session) throw new Error("Local result has no matching session");
            const raw = claudeUsage(message);
            const usage = { ...raw, source: "local.claude.result.modelUsage" as const, scope: "unknown" as const,
              coverage: "producer_reported_unknown" as const, inputSemantics: "unknown" as const, reasoningSemantics: "unknown" as const,
              models: raw.models.map(model => ({ ...model, provider: "local", canonicalModel: null })), costUsd: null, costPrecision: "unknown" as const };
            const success = message.subtype === "success" && !message.is_error;
            const missing = success && outputSchema !== undefined && message.structured_output === undefined;
            const output = success && !missing && outputSchema ? JSON.parse(redact(JSON.stringify(message.structured_output))) : undefined;
            if (reviewer && success && !missing) {
              yield { type: "text_start" };
              yield { type: "text_delta", text: localReviewText(output) };
            }
            final = { type: "done", ok: success && !missing, error: !success ? "Local inference failed; check the endpoint and model configuration" : missing ? "Local structured output is missing" : undefined,
              ...(output !== undefined ? { output } : {}), durationMs: message.duration_ms, numTurns: message.num_turns, usage };
          }
        }
      } finally { q.close(); }
      const tail = text.flush(); if (tail) yield { type: "text_delta", text: tail };
      await turn.close().catch(error => { this.cleanupFailed = true; throw error; });
      if (ac.signal.aborted || input.signal.aborted) throw new Error(timedOut ? "Local inference timed out" : "Local run cancelled");
      yield final ?? { type: "done", ok: false, error: "Local inference ended without a result" };
    } catch (error) {
      yield { type: "done", ok: false, error: timedOut ? "Local inference timed out" : input.signal.aborted ? "Local run cancelled" : redact(error instanceof Error ? error.message : "Local inference failed").slice(0, 1000) };
    } finally {
      clearTimeout(timer); ac.abort(); input.signal.removeEventListener("abort", abort);
      try { await turn?.close(); } catch { this.cleanupFailed = true; }
      release?.();
    }
  }
}
