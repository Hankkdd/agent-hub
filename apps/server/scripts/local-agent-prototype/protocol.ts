import { LocalPrototypeError, type Harness } from "./config";
export interface Tokens { input: number | null; output: number | null; cachedInput: number | null; reasoningOutput: number | null }
export interface Observation { scope: "step" | "turn_unverified"; counters: Tokens }
export interface Telemetry { answer: string; turns: number; tools: number; toolErrors: number; observations: Observation[] }
const record = (x: unknown): Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new LocalPrototypeError("MALFORMED_PROTOCOL");
  return x as Record<string, unknown>;
};
const count = (x: unknown): number | null => Number.isSafeInteger(x) && (x as number) >= 0 ? x as number : null;

/** Keep producer observations separate; these counters do not establish additive call accounting. */
export function parseProtocol(harness: Harness, stdout: string): Telemetry {
  if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) throw new LocalPrototypeError("OUTPUT_LIMIT");
  const result: Telemetry = { answer: "", turns: 0, tools: 0, toolErrors: 0, observations: [] };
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
  return result;
}
