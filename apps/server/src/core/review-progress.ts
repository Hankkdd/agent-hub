import { createHash } from "node:crypto";
import type { TaskEvent, ReviewProgressBasis } from "@agent-hub/shared";

const TEXT_LIMIT = 256_000;
const EVENT_LIMIT = 4_096;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Includes the actual review instructions, model/session settings and test policy supplied by Host. */
export function reviewContextHash(context: unknown): string | null {
  try {
    const text = JSON.stringify(context);
    return typeof text === "string" && text.length <= TEXT_LIMIT ? digest(text) : null;
  } catch { return null; }
}

function evidenceKey(event: TaskEvent): string | null | undefined {
  if (event.type !== "tool_call" && event.type !== "test_result") return undefined;
  if (event.type === "tool_call" && /^(?:Edit|Write|MultiEdit|apply_patch|file_change)$/i.test(event.name)) return undefined;
  if (event.type === "tool_call" && (event.pending || event.output === undefined || typeof event.isError !== "boolean")) return null;
  let output = event.output!;
  if (output.length > TEXT_LIMIT || /(?:\btruncated:|\[truncated\b|\d+ (?:more|earlier) characters)/i.test(output)) return null;
  if (event.type === "tool_call" && /(?:^|__)run_diagnostic$/.test(event.name)) {
    try {
      const result = JSON.parse(output);
      if (!result || typeof result.output !== "string" || typeof result.timedOut !== "boolean" || result.truncated !== false) return null;
      // Collection timestamps and elapsed time alone are not new diagnostic evidence.
      output = JSON.stringify([result.exitCode, result.timedOut, result.truncated, result.output]);
    } catch { return null; }
  }
  const input = event.type === "tool_call" ? event.input : event.command;
  if (input.length > TEXT_LIMIT) return null;
  return digest(JSON.stringify(event.type === "tool_call"
    ? [event.name, input, output, event.sideEffect, event.isError]
    : ["test_result", input, event.exitCode, output]));
}

/** Compare observations, not event counts, timestamps or an author's claim that work is complete. */
export function reviewEvidenceChange(events: TaskEvent[], previousAuthorStart: number, authorStart: number, authorId: string): "same" | "new" | "unknown" {
  const relevant = events.filter(event => event.seq > previousAuthorStart);
  if (relevant.length > EVENT_LIMIT) return "unknown";
  const known = new Set<string>();
  let incomplete = false;
  for (const event of relevant.filter(event => event.seq <= authorStart)) {
    const key = evidenceKey(event);
    if (key === null) incomplete = true;
    else if (key !== undefined) known.add(key);
  }
  let uncertain = false;
  for (const event of relevant.filter(event => event.seq > authorStart && (event.sessionId === authorId || event.sessionId === null))) {
    const key = evidenceKey(event);
    if (key === null) uncertain = true;
    else if (key !== undefined && !known.has(key)) {
      if (incomplete) uncertain = true;
      else return "new";
    }
  }
  return uncertain ? "unknown" : "same";
}

export function reviewMadeNoProgress(previous: ReviewProgressBasis | undefined, current: ReviewProgressBasis,
  events: TaskEvent[], authorId: string): boolean {
  return previous?.version === 1 && current.version === 1 && previous.sourceTree !== null &&
    previous.sourceTree === current.sourceTree && previous.contextHash !== null && previous.contextHash === current.contextHash &&
    current.authorStartSeq >= previous.evidenceThroughSeq &&
    reviewEvidenceChange(events.filter(event => event.seq <= current.evidenceThroughSeq), previous.authorStartSeq, current.authorStartSeq, authorId) === "same";
}
