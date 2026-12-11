import { describe, expect, it } from "vitest";
import type { TaskEvent, ReviewProgressBasis } from "@agent-hub/shared";
import { reviewContextHash, reviewEvidenceChange, reviewMadeNoProgress } from "../src/core/review-progress";

const event = (seq: number, payload: object, sessionId: string | null = "author") =>
  ({ id: `event-${seq}`, taskId: "task", sessionId, seq, createdAt: "", ...payload }) as TaskEvent;
const tool = (seq: number, output: string, extra: object = {}) => event(seq,
  { type: "tool_call", name: "shell", input: "run-tests", output, sideEffect: "shell", isError: false, ...extra });
const basis = (extra: Partial<ReviewProgressBasis> = {}): ReviewProgressBasis => ({
  version: 1, sourceTree: "tree", contextHash: "context", authorStartSeq: 0, evidenceThroughSeq: 4, ...extra,
});
const current = (extra: Partial<ReviewProgressBasis> = {}) => basis({ authorStartSeq: 8, evidenceThroughSeq: 12, ...extra });

describe("review progress", () => {
  it("stops an unchanged source/context with only narrative or duplicate observations", () => {
    const events = [tool(1, "test failed"), event(9, { type: "agent_text", text: "I have fixed everything" }), tool(10, "test failed")];
    expect(reviewMadeNoProgress(basis(), current(), events, "author")).toBe(true);
    expect(reviewMadeNoProgress(basis(), current(), [], "author")).toBe(true);
  });

  it("retains review for new completed tool or test evidence without a source change", () => {
    expect(reviewMadeNoProgress(basis(), current(), [tool(1, "failed"), tool(9, "passed")], "author")).toBe(false);
    const tests = [event(5, { type: "test_result", command: "check", exitCode: 1, output: "failure", round: 1 }, null),
      event(9, { type: "test_result", command: "check", exitCode: 0, output: "passed", round: 2 }, null)];
    expect(reviewEvidenceChange(tests, 0, 8, "author")).toBe("new");
    expect(reviewEvidenceChange([tool(1, "same", { isError: true }), tool(9, "same", { isError: false })], 0, 8, "author")).toBe("new");
  });

  it("deduplicates tests independently of round and event identity", () => {
    const tests = [1, 9].map(seq => event(seq, { type: "test_result", command: "check", exitCode: 1, output: "failure", round: seq }, null));
    expect(reviewEvidenceChange(tests, 0, 8, "author")).toBe("same");
  });

  it("does not mistake a file-write acknowledgment for new evidence", () => {
    expect(reviewMadeNoProgress(basis(), current(), [tool(9, "File updated", { name: "Edit", input: "file.ts" })], "author")).toBe(true);
  });

  it("compares the diagnostic outcome instead of collection timestamps and duration", () => {
    const diagnostic = (seq: number, output: string, truncated = false) => tool(seq,
      JSON.stringify({ output, exitCode: 0, timedOut: false, truncated, collectedAt: `time-${seq}`, durationMs: seq }),
      { name: "mcp__agenthub__run_diagnostic", sideEffect: "none" });
    expect(reviewEvidenceChange([diagnostic(1, "same"), diagnostic(9, "same")], 0, 8, "author")).toBe("same");
    expect(reviewEvidenceChange([diagnostic(1, "same"), diagnostic(9, "changed")], 0, 8, "author")).toBe("new");
    expect(reviewEvidenceChange([diagnostic(1, "same"), diagnostic(9, "same", true)], 0, 8, "author")).toBe("unknown");
  });

  it.each([
    { pending: true }, { output: undefined }, { isError: undefined }, { output: "… (500 more characters)" },
    { output: "x".repeat(256_001) }, { name: "run_diagnostic", output: "invalid JSON" },
  ])("does not stop when current tool evidence is incomplete: %j", extra => {
    expect(reviewMadeNoProgress(basis(), current(), [tool(9, "output", extra)], "author")).toBe(false);
  });

  it("does not equate an unseen output with an incomplete previous observation", () => {
    expect(reviewEvidenceChange([tool(1, "clipped", { pending: true }), tool(9, "new")], 0, 8, "author")).toBe("unknown");
  });

  it("treats an excessive event scan as unknown and excludes events after capture", () => {
    const events = Array.from({ length: 4_097 }, (_, i) => event(i + 1, { type: "agent_text", text: "reply" }));
    expect(reviewEvidenceChange(events, 0, 8, "author")).toBe("unknown");
    expect(reviewMadeNoProgress(basis(), current(), [tool(13, "later evidence")], "author")).toBe(true);
  });

  it.each([
    { sourceTree: "changed" }, { sourceTree: null }, { contextHash: "changed" }, { contextHash: null },
    { authorStartSeq: 3 },
  ])("requires comparable source and context: %j", extra => {
    expect(reviewMadeNoProgress(basis(), current(extra), [], "author")).toBe(false);
  });

  it("requires a complete previous checkpoint and supports serialized replay", () => {
    expect(reviewMadeNoProgress(undefined, current(), [], "author")).toBe(false);
    expect(reviewMadeNoProgress(basis({ sourceTree: null }), current(), [], "author")).toBe(false);
    expect(reviewMadeNoProgress(JSON.parse(JSON.stringify(basis())), current(), [], "author")).toBe(true);
  });

  it("hashes actual context fields and refuses an oversized input", () => {
    const context = { requests: ["requirement"], rules: "rule", session: "reviewer", model: "model", testCommand: "check" };
    expect(reviewContextHash(context)).toBe(reviewContextHash({ ...context }));
    for (const key of Object.keys(context)) expect(reviewContextHash({ ...context, [key]: "changed" })).not.toBe(reviewContextHash(context));
    expect(reviewContextHash("x".repeat(256_001))).toBeNull();
  });
});
