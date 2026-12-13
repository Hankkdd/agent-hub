import { decodeTextAnswer, renderStructuredAnswer, type AnswerFormat } from "./answers";
import { LocalPrototypeError, type Harness } from "./config";
export interface Tokens { input: number | null; output: number | null; cachedInput: number | null; reasoningOutput: number | null }
export interface Observation { scope: "step" | "turn_unverified" | "run_unverified"; counters: Tokens }
export interface Telemetry { answer: string; turns: number; tools: number; toolErrors: number; diagnosticItems: number; observations: Observation[] }
const record = (x: unknown): Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new LocalPrototypeError("MALFORMED_PROTOCOL");
  return x as Record<string, unknown>;
};
const count = (x: unknown): number | null => Number.isSafeInteger(x) && (x as number) >= 0 ? x as number : null;

/** Keep producer observations separate; these counters do not establish additive call accounting. */
export function parseProtocol(harness: Harness, stdout: string, expectedModel?: string, format?: AnswerFormat): Telemetry {
  if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) throw new LocalPrototypeError("OUTPUT_LIMIT");
  if (harness === "claude") return parseClaude(stdout, expectedModel, format);
  const result: Telemetry = { answer: "", turns: 0, tools: 0, toolErrors: 0, diagnosticItems: 0, observations: [] };
  const seen = new Map<string, string>();
  let terminal = false, session: string | undefined;
  for (const line of stdout.split("\n").filter(x => x.trim())) {
    let event: Record<string, unknown>;
    try { event = record(JSON.parse(line)); } catch { throw new LocalPrototypeError("MALFORMED_PROTOCOL"); }
    if (terminal) throw new LocalPrototypeError("AFTER_RESULT");
    if (harness === "codex") {
      if (event.type === "thread.started") {
        if (session || typeof event.thread_id !== "string") throw new LocalPrototypeError("SESSION_MISMATCH");
        session = event.thread_id;
      } else if (event.type === "turn.started") {
        result.turns++;
      } else if (event.type === "turn.completed") {
        const usage = record(event.usage ?? {});
        result.observations.push({ scope: "turn_unverified", counters: { input: count(usage.input_tokens), output: count(usage.output_tokens),
          cachedInput: count(usage.cached_input_tokens), reasoningOutput: null } });
        terminal = true;
      } else if (event.type === "item.completed") {
        const item = record(event.item);
        if (typeof item.id !== "string") throw new LocalPrototypeError("MALFORMED_PROTOCOL");
        if (seen.has(item.id)) throw new LocalPrototypeError("DUPLICATE_ITEM");
        seen.set(item.id, line);
        if (item.type === "agent_message") result.answer = typeof item.text === "string" ? item.text : "";
        else if (item.type === "command_execution" || item.type === "file_change" || item.type === "mcp_tool_call") {
          result.tools++;
          if (item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0)) result.toolErrors++;
        } else if (item.type === "error") {
          // The CLI also uses error items for model-metadata warnings before a successful turn.
          // Retain their count; process failure and terminal events still decide completion.
          result.diagnosticItems++;
        } else if (item.type !== "reasoning" && item.type !== "todo_list") throw new LocalPrototypeError("UNSUPPORTED_ITEM");
      } else if (!["item.started", "item.updated"].includes(String(event.type))) throw new LocalPrototypeError("PROVIDER_OR_PROTOCOL_ERROR");
    } else {
      if (typeof event.sessionID !== "string" || (session && event.sessionID !== session)) throw new LocalPrototypeError("SESSION_MISMATCH");
      session = event.sessionID;
      const part = record(event.part);
      if (typeof part.id !== "string") throw new LocalPrototypeError("MALFORMED_PROTOCOL");
      if (seen.has(part.id)) throw new LocalPrototypeError("DUPLICATE_ITEM");
      seen.set(part.id, line);
      if (event.type === "text") result.answer = typeof part.text === "string" ? part.text : "";
      else if (event.type === "step_start") result.turns++;
      else if (event.type === "tool_use") {
        const state = record(part.state);
        if (!["completed", "error"].includes(String(state.status))) throw new LocalPrototypeError("INCOMPLETE_TOOL");
        result.tools++; if (state.status === "error") result.toolErrors++;
      } else if (event.type === "step_finish") {
        const tokens = record(part.tokens ?? {}), cache = record(tokens.cache ?? {});
        result.observations.push({ scope: "step", counters: { input: count(tokens.input), output: count(tokens.output),
          cachedInput: count(cache.read), reasoningOutput: count(tokens.reasoning) } });
        terminal = part.reason === "stop";
      } else if (event.type !== "reasoning") throw new LocalPrototypeError("PROVIDER_OR_PROTOCOL_ERROR");
    }
  }
  if (!session || !terminal || result.turns === 0) throw new LocalPrototypeError("INCOMPLETE_RESULT");
  if (format) {
    const rendered = decodeTextAnswer(format, result.answer);
    if (rendered === null) throw new LocalPrototypeError("INVALID_STRUCTURED_OUTPUT");
    result.answer = rendered;
  }
  return result;
}

function parseClaude(stdout: string, expectedModel?: string, format?: AnswerFormat): Telemetry {
  const result: Telemetry = { answer: "", turns: 0, tools: 0, toolErrors: 0, diagnosticItems: 0, observations: [] };
  const tools = new Map<string, string>(), completed = new Set<string>(), frames = new Set<string>();
  let session: string | undefined, terminal = false;
  for (const line of stdout.split("\n").filter(value => value.trim())) {
    let event: Record<string, unknown>;
    try { event = record(JSON.parse(line)); } catch { throw new LocalPrototypeError("MALFORMED_PROTOCOL"); }
    if (terminal) throw new LocalPrototypeError("AFTER_RESULT");
    // The pinned CLI emits this presentation-only invalidation before its session init.
    if (event.type === "system" && event.subtype === "ui_invalidate") continue;
    if (typeof event.session_id !== "string" || !event.session_id || (session && session !== event.session_id)) throw new LocalPrototypeError("SESSION_MISMATCH");
    if (event.parent_tool_use_id) throw new LocalPrototypeError("NESTED_AGENT_UNSUPPORTED");
    if (typeof event.uuid === "string") {
      if (frames.has(event.uuid)) throw new LocalPrototypeError("DUPLICATE_ITEM");
      frames.add(event.uuid);
    }
    if (event.type === "system" && event.subtype === "init") {
      if (session) throw new LocalPrototypeError("DUPLICATE_INIT");
      if (expectedModel && event.model !== expectedModel) throw new LocalPrototypeError("MODEL_MISMATCH");
      session = event.session_id;
      continue;
    }
    if (!session) throw new LocalPrototypeError("MISSING_INIT");
    if (event.type === "system" && event.subtype === "thinking_tokens") {
      // The native CLI emits approximate progress on real inference. It is not billed usage.
      if (count(event.estimated_tokens) === null || count(event.estimated_tokens_delta) === null) throw new LocalPrototypeError("MALFORMED_PROTOCOL");
      continue;
    }
    if (event.type === "assistant") {
      if (event.error) throw new LocalPrototypeError("PROVIDER_ERROR");
      const message = record(event.message);
      if (!Array.isArray(message.content)) throw new LocalPrototypeError("MALFORMED_PROTOCOL");
      for (const value of message.content) {
        const block = record(value);
        if (block.type === "tool_use") {
          if (typeof block.id !== "string" || typeof block.name !== "string") throw new LocalPrototypeError("MALFORMED_PROTOCOL");
          const signature = JSON.stringify([block.name, block.input]);
          if (tools.has(block.id) && tools.get(block.id) !== signature) throw new LocalPrototypeError("CONFLICTING_TOOL");
          tools.set(block.id, signature);
        }
      }
    } else if (event.type === "user") {
      const message = record(event.message);
      if (typeof message.content === "string") continue;
      if (!Array.isArray(message.content)) throw new LocalPrototypeError("MALFORMED_PROTOCOL");
      for (const value of message.content) {
        const block = record(value);
        if (block.type !== "tool_result") continue;
        if (typeof block.tool_use_id !== "string" || !tools.has(block.tool_use_id) || completed.has(block.tool_use_id)) throw new LocalPrototypeError("UNMATCHED_TOOL_RESULT");
        completed.add(block.tool_use_id);
        if (block.is_error === true) result.toolErrors++;
      }
    } else if (event.type === "result") {
      if (event.subtype !== "success" || event.is_error !== false) throw new LocalPrototypeError("PROVIDER_OR_PROTOCOL_ERROR");
      if (Array.isArray(event.permission_denials) && event.permission_denials.length) throw new LocalPrototypeError("PERMISSION_DENIED");
      if (tools.size !== completed.size) throw new LocalPrototypeError("INCOMPLETE_TOOL");
      const turns = count(event.num_turns);
      if (!turns) throw new LocalPrototypeError("MALFORMED_PROTOCOL");
      const usage = record(event.usage ?? {});
      if (format) {
        if (event.structured_output === undefined) throw new LocalPrototypeError("STRUCTURED_OUTPUT_REQUIRED");
        const rendered = renderStructuredAnswer(format, event.structured_output);
        if (rendered === null) throw new LocalPrototypeError("INVALID_STRUCTURED_OUTPUT");
        result.answer = rendered;
      } else result.answer = typeof event.result === "string" ? event.result : "";
      result.turns = turns; result.tools = tools.size;
      result.observations.push({ scope: "run_unverified", counters: { input: count(usage.input_tokens), output: count(usage.output_tokens),
        cachedInput: count(usage.cache_read_input_tokens), reasoningOutput: null } });
      terminal = true;
    } else if (event.type !== "rate_limit_event") throw new LocalPrototypeError("PROVIDER_OR_PROTOCOL_ERROR");
  }
  if (!session || !terminal) throw new LocalPrototypeError("INCOMPLETE_RESULT");
  return result;
}
