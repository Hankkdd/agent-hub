import { describe, expect, it } from "vitest";
import type { Task, TaskEvent } from "@agent-hub/shared";
import { analytics } from "../src/core/analytics";

const window = { start: "2026-01-01T00:00:00.000Z", end: "2026-02-01T00:00:00.000Z" };
const task = (id: string, createdAt: string, status: Task["status"]): Task => ({ id, createdAt, status } as Task);
const event = (id: string, taskId: string, createdAt: string, payload: object): TaskEvent =>
  ({ id, taskId, createdAt, endedAt: createdAt, seq: 1, sessionId: null, ...payload }) as TaskEvent;

describe("analytics projection", () => {
  it("uses creation time for current task status and event time for executions, without counting duplicate or deleted events", () => {
    const tasks = [task("old", "2025-12-31T23:59:59.999Z", "done"), task("new", window.start, "running"), task("end", window.end, "done")];
    const test = event("test", "old", window.start, { type: "test_result", exitCode: 0 });
    const result = analytics(tasks, [test, test, event("review", "old", "2026-01-10T00:00:00.000Z", { type: "review_result", verdict: "changes", operationId: "pr" }),
      event("end", "new", window.end, { type: "test_result", exitCode: 1 }), event("deleted", "deleted", window.start, { type: "test_result", exitCode: 1 })], window);
    expect(result.tasks).toBe(1);
    expect(result.statuses).toEqual({ running: 1 });
    expect(result.tests).toEqual({ passed: 1, failed: 0, unknown: 0 });
    expect(result.reviews).toEqual({ approve: 0, changes: 1 });
  });
  it("requires the first call start for thread-start spans and excludes crossing or missing starts", () => {
    const base = task("t", window.start, "done");
    const start = event("start", "t", window.start, { type: "invocation_started", callId: "first", startedAt: window.start });
    const first = event("first-end", "t", "2026-01-02T00:00:00.000Z", { type: "invocation_finished", callId: "first", startedAt: window.start, usage: { models: [], counters: { output: null }, inputInclusiveCache: null, availability: "unknown", partial: true } });
    const usage = { availability: "recorded", partial: false, inputInclusiveCache: null, models: [], counters: { output: null },
      interval: { from: { eventId: "first-end", callId: "first", origin: "thread_start" }, inputInclusiveCache: 10, counters: { output: 5 } } };
    const finish = event("finish", "t", "2026-01-10T00:00:00.000Z", { type: "invocation_finished", usage });
    expect(analytics([base], [start, first, finish, finish], window).usage).toMatchObject({ intervals: 1, intervalInput: 10, intervalOutput: 5 });
    expect(analytics([base], [first, finish], window).usage).toMatchObject({ intervals: 0, excludedIntervals: 1 });
    const earlierTime = "2025-12-31T23:59:59.999Z";
    const earlier = { ...start, startedAt: earlierTime } as TaskEvent;
    const earlierFirst = { ...first, startedAt: earlierTime } as TaskEvent;
    expect(analytics([base], [earlier, earlierFirst, finish], window).usage.intervals).toBe(0);
  });

  it("uses the earlier call start as a conservative bound for a prior reading", () => {
    const base = task("t", window.start, "done");
    const priorStart = "2025-12-31T23:59:59.999Z";
    const start = event("start", "t", priorStart, { type: "invocation_started", callId: "first", startedAt: priorStart });
    const first = event("first-end", "t", window.start, { type: "invocation_finished", callId: "first", startedAt: priorStart, usage: { models: [], counters: { output: null }, inputInclusiveCache: null, availability: "unknown", partial: true } });
    const usage = { availability: "recorded", partial: false, inputInclusiveCache: null, models: [], counters: { output: null },
      interval: { from: { eventId: "first-end", callId: "first", origin: "reading" }, inputInclusiveCache: 10, counters: { output: 5 } } };
    const finish = event("finish", "t", "2026-01-10T00:00:00.000Z", { type: "invocation_finished", usage });
    expect(analytics([base], [start, first, finish], window).usage).toMatchObject({ intervals: 0, excludedIntervals: 1, intervalInput: null });
    expect(analytics([base], [first, finish], window).usage.excludedIntervals).toBe(1);
    const withinStart = { ...start, createdAt: window.start, startedAt: window.start } as TaskEvent;
    const withinFirst = { ...first, startedAt: window.start } as TaskEvent;
    expect(analytics([base], [withinStart, withinFirst, finish], window).usage).toMatchObject({ intervals: 1, intervalInput: 10 });
    const codexFinish = { ...finish, provider: "codex" } as TaskEvent;
    expect(analytics([base], [withinStart, withinFirst, codexFinish], window).usage).toMatchObject({ intervals: 0, excludedIntervals: 1 });
    const lateFinish = { ...finish, createdAt: window.end, endedAt: window.end } as TaskEvent;
    expect(analytics([base], [withinStart, withinFirst, lateFinish], window).usage).toMatchObject({ intervals: 0, excludedIntervals: 1 });
  });

  it("retains known normalized model subtotals when the call total is incomplete", () => {
    const counters = (input: number | null, output: number | null) => ({ input, output, cachedInput: 2, cacheWriteInput: 1 });
    const usage = { availability: "recorded", partial: true, inputInclusiveCache: null, counters: { output: null },
      observation: { inputSemantics: "fresh_separate_cache_buckets" }, models: [{ counters: counters(4, 8) }, { counters: counters(null, null) }] };
    const finish = event("finish", "t", window.start, { type: "invocation_finished", usage });
    expect(analytics([task("t", window.start, "done")], [finish], window).usage).toMatchObject({ input: 7, output: 8, partial: 1, unknown: 1 });
  });
  it("does not add an unverified Codex thread observation to known totals", () => {
    const usage = { availability: "recorded", partial: true, inputInclusiveCache: null, counters: { output: null }, models: [],
      observation: { source: "codex.turn.completed.usage", inputSemantics: "unknown", threadAggregate: { counters: { input: 100, output: 50 } } } };
    const finish = event("codex", "t", window.start, { type: "invocation_finished", usage });
    expect(analytics([task("t", window.start, "done")], [finish], window).usage).toMatchObject({ finished: 1, input: null, output: null, unknown: 1, partial: 1 });
  });

});

it("uses the sidebar root traversal for inherited projects, cycles and duplicate names", async () => {
  const { analyticsProjects } = await import("../src/core/analytics");
  const row = (id: string, parent?: string) => ({ ...task(id, window.start, "done"), options: { reportsTo: parent } });
  const rows = [row("root"), row("child", "root"), row("a", "b"), row("b", "a"), row("none")];
  const facts = [
    { taskId: "root", project: { id: "/one/name", name: "name" }, pendingAsk: false, awaitingAcceptance: false },
    { taskId: "child", project: { id: "/wrong", name: "wrong" }, pendingAsk: false, awaitingAcceptance: false },
    { taskId: "a", project: { id: "/two/name", name: "name" }, pendingAsk: false, awaitingAcceptance: false },
  ];
  const { assignments, projects } = analyticsProjects(rows, facts);
  expect(assignments.get("child")).toBe("/one/name");
  expect(assignments.get("b")).toBe("/two/name");
  expect(assignments.get("none")).toBe("other");
  expect(projects).toEqual([{ id: "/one/name", name: "name", pathHint: "/one/name" }, { id: "/two/name", name: "name", pathHint: "/two/name" }, { id: "other", name: null, pathHint: null }]);
});
