import type { Task, TaskEvent } from "@agent-hub/shared";
import { counter } from "../agents/usage";

/** A half-open UTC period. A null start means all retained history. */
export interface AnalyticsWindow { start: string | null; end: string }
const inside = (time: string, window: AnalyticsWindow) => (!window.start || time >= window.start) && time < window.end;
const add = (values: (number | null)[]) => {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? counter(known.reduce((a, b) => a + b, 0)) : null;
};

/** Projected only from retained tasks and their own persisted events. */
export function analytics(tasks: Task[], history: TaskEvent[], window: AnalyticsWindow) {
  const taskIds = new Set(tasks.map(t => t.id));
  const seen = new Set<string>();
  const events = history.filter(e => {
    if (!taskIds.has(e.taskId) || seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
  const byId = new Map(events.map(e => [e.id, e]));
  const created = tasks.filter(t => inside(t.createdAt, window));
  const statuses: Record<string, number> = {};
  for (const task of created) statuses[task.status] = (statuses[task.status] ?? 0) + 1;
  const tests = events.filter(e => e.type === "test_result" && inside(e.createdAt, window));
  const reviews = events.filter(e => e.type === "review_result" && inside(e.createdAt, window));
  const starts = events.filter(e => e.type === "invocation_started" && inside(e.createdAt, window));
  const calls = events.filter(e => e.type === "invocation_finished" && inside(e.endedAt, window));
  const intervals = events.filter(e => {
    if (e.type !== "invocation_finished" || !e.usage.interval || (window.start && e.createdAt < window.start)) return false;
    const from = byId.get(e.usage.interval.from.eventId);
    return !from || from.type !== "invocation_finished" || !from.startedAt || from.startedAt < window.end;
  });
  const included = intervals.filter(e => {
    if (e.type !== "invocation_finished" || !e.usage.interval || e.provider === "codex" || e.usage.observation?.source === "codex.turn.completed.usage") return false;
    const from = byId.get(e.usage.interval.from.eventId);
    if (!from || from.type !== "invocation_finished" || from.taskId !== e.taskId || from.callId !== e.usage.interval.from.callId) return false;
    // A reading can precede its completion event. The invocation start is a conservative
    // lower bound for both a reading and a thread-start interval.
    const matches = events.filter(candidate => candidate.type === "invocation_started" && candidate.taskId === e.taskId && candidate.callId === from.callId);
    const start = matches[0];
    if (matches.length !== 1 || !start || start.type !== "invocation_started") return false;
    const beginning = start.startedAt;
    if (!Number.isFinite(Date.parse(beginning)) || beginning !== from.startedAt || beginning > start.createdAt || start.createdAt > from.createdAt) return false;
    return inside(beginning, window) && inside(e.createdAt, window) && beginning <= e.createdAt;
  });
  return {
    tasks: created.length, statuses,
    tests: { passed: tests.filter(e => e.type === "test_result" && e.exitCode === 0).length,
      failed: tests.filter(e => e.type === "test_result" && e.exitCode !== null && e.exitCode !== 0).length,
      unknown: tests.filter(e => e.type === "test_result" && e.exitCode === null).length },
    reviews: { approve: reviews.filter(e => e.type === "review_result" && e.verdict === "approve").length,
      changes: reviews.filter(e => e.type === "review_result" && e.verdict === "changes").length },
    usage: { started: starts.length, finished: calls.length,
      unknown: calls.filter(e => e.type === "invocation_finished" && (e.provider === "codex" || e.usage.observation?.source === "codex.turn.completed.usage" || e.usage.availability === "unknown" || e.usage.inputInclusiveCache === null || e.usage.counters.output === null)).length,
      unavailable: calls.filter(e => e.type === "invocation_finished" && e.usage.availability === "unavailable").length,
      partial: calls.filter(e => e.type === "invocation_finished" && (e.usage.partial || e.provider === "codex" || e.usage.observation?.source === "codex.turn.completed.usage")).length,
      input: add(calls.flatMap(e => e.type === "invocation_finished" && e.provider !== "codex" && e.usage.observation?.source !== "codex.turn.completed.usage" ? e.usage.models.map(model => {
        const semantics = e.usage.observation?.inputSemantics;
        if (semantics === "inclusive_cache_subset") return model.counters.input;
        const { input, cachedInput, cacheWriteInput } = model.counters;
        return semantics === "fresh_separate_cache_buckets" && input !== null && cachedInput !== null && cacheWriteInput !== null
          ? counter(input + cachedInput + cacheWriteInput) : null;
      }) : [])),
      output: add(calls.flatMap(e => e.type === "invocation_finished" && e.provider !== "codex" && e.usage.observation?.source !== "codex.turn.completed.usage" ? e.usage.models.map(model => model.counters.output) : [])),
      intervals: included.length, excludedIntervals: intervals.length - included.length,
      intervalInput: add(included.flatMap(e => e.type === "invocation_finished" ? [e.usage.interval!.inputInclusiveCache] : [])),
      intervalOutput: add(included.flatMap(e => e.type === "invocation_finished" ? [e.usage.interval!.counters.output] : [])) },
  };
}

export interface AnalyticsProject { id: string; name: string | null; pathHint: string | null }

/** Matches the sidebar's root-first traversal, including its deterministic cycle handling. */
export function analyticsProjects(tasks: Task[], summaries: import("@agent-hub/shared").TaskListSummary[]) {
  const facts = new Map(summaries.map(s => [s.taskId, s.project]));
  const ids = new Set(tasks.map(t => t.id));
  const children = new Map<string, Task[]>();
  for (const task of tasks) {
    const parent = task.options.reportsTo;
    if (parent && parent !== task.id && ids.has(parent)) children.set(parent, [...children.get(parent) ?? [], task]);
  }
  const assignments = new Map<string, string>();
  const groups = new Map<string, AnalyticsProject>();
  const visit = (task: Task, id: string) => {
    if (assignments.has(task.id)) return;
    assignments.set(task.id, id);
    for (const child of children.get(task.id) ?? []) visit(child, id);
  };
  const tree = (root: Task) => {
    if (assignments.has(root.id)) return;
    const project = facts.get(root.id);
    const id = project?.id ?? "other";
    if (!groups.has(id)) groups.set(id, { id, name: project?.name ?? null, pathHint: null });
    visit(root, id);
  };
  for (const task of tasks) {
    const parent = task.options.reportsTo;
    if (!parent || parent === task.id || !ids.has(parent)) tree(task);
  }
  for (const task of tasks) tree(task);
  if (!groups.has("other")) groups.set("other", { id: "other", name: null, pathHint: null });
  const projects = [...groups.values()];
  for (const project of projects) if (project.name && projects.some(p => p.id !== project.id && p.name === project.name)) project.pathHint = project.id;
  projects.sort((a, b) => a.name === null ? 1 : b.name === null ? -1 : a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { assignments, projects };
}

type EvidenceKind = "task" | "test" | "review" | "usage" | "codex";
interface EvidenceItem { taskId: string; title: string; kind: EvidenceKind; eventId: string | null; seq: number | null; observedAt: string; codex: { input: number | null; output: number | null; cachedInput: number | null } | null }
interface Cursor { end: string; period: string; project: string; after: string }
const PAGE_SIZE = 50;
export function decodeAnalyticsCursor(value: string): Cursor | null {
  try {
    if (value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const c: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!c || typeof c !== "object" || !("end" in c) || !("period" in c) || !("project" in c) || !("after" in c) ||
      typeof c.end !== "string" || !Number.isFinite(Date.parse(c.end)) || new Date(c.end).toISOString() !== c.end ||
      typeof c.period !== "string" || typeof c.project !== "string" || typeof c.after !== "string" || c.after.length > 2048) return null;
    return { end: c.end, period: c.period, project: c.project, after: c.after };
  } catch { return null; }
}

export function analyticsResponse(tasks: Task[], history: TaskEvent[], summaries: import("@agent-hub/shared").TaskListSummary[],
  period: "7d" | "30d" | "90d" | "all", selectedProject: string, end: string, after = "") {
  const start = period === "all" ? null : new Date(Date.parse(end) - Number.parseInt(period, 10) * 86_400_000).toISOString();
  const window = { start, end };
  const { projects, assignments } = analyticsProjects(tasks, summaries);
  const selected = tasks.filter(t => selectedProject === "all" || assignments.get(t.id) === selectedProject);
  const selectedIds = new Set(selected.map(t => t.id));
  const selectedEvents = history.filter(e => selectedIds.has(e.taskId));
  const projection = analytics(selected, selectedEvents, window);
  const measured = new Set(selectedEvents.filter(e => e.type === "invocation_started" || e.type === "invocation_finished").map(e => e.taskId));
  const titles = new Map(selected.map(t => [t.id, t.title]));
  const entries: { key: string; item: EvidenceItem }[] = [];
  const insert = (item: EvidenceItem, suffix = "") => {
    const key = JSON.stringify([item.observedAt, item.taskId, item.eventId ?? "", item.kind, suffix]);
    entries.push({ key, item });
  };
  for (const task of selected) if (inside(task.createdAt, window)) insert({ taskId: task.id, title: task.title, kind: "task", eventId: null, seq: null, observedAt: task.createdAt, codex: null });
  const seen = new Set<string>();
  for (const e of selectedEvents) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const observedAt = e.type === "invocation_finished" ? e.endedAt : e.createdAt;
    if (!inside(observedAt, window)) continue;
    const kind: EvidenceKind | null = e.type === "test_result" ? "test" : e.type === "review_result" ? "review" :
      e.type === "invocation_started" || e.type === "invocation_finished" ? "usage" : null;
    if (!kind) continue;
    const item: EvidenceItem = { taskId: e.taskId, title: titles.get(e.taskId)!, kind, eventId: e.id, seq: e.seq, observedAt, codex: null };
    insert(item);
    if (e.type === "invocation_finished") {
      for (const [index, observation] of [e.usage.observation, e.usage.previousObservation].entries()) {
        if (observation?.source !== "codex.turn.completed.usage") continue;
        const counters = observation.threadAggregate ? [observation.threadAggregate.counters] : observation.models.map(m => m.counters);
        for (const [modelIndex, c] of counters.entries()) {
          insert({ ...item, kind: "codex", codex: { input: counter(c.input), output: counter(c.output), cachedInput: counter(c.cachedInput) } }, `${index}:${modelIndex}`);
        }
      }
    }
  }
  entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const remaining = entries.filter(e => e.key > after);
  const page = remaining.slice(0, PAGE_SIZE);
  const nextCursor = remaining.length > PAGE_SIZE ? Buffer.from(JSON.stringify({ end, period, project: selectedProject, after: page.at(-1)!.key })).toString("base64url") : null;
  return { window, projects, selectedProject,
    tasks: { created: projection.tasks, statuses: projection.statuses, unrecordedUsageTasks: selected.filter(t => inside(t.createdAt, window) && !measured.has(t.id)).length },
    tests: projection.tests, reviews: projection.reviews, usage: projection.usage, evidence: { items: page.map(e => e.item), nextCursor } };
}
