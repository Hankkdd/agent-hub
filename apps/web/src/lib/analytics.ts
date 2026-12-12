export type AnalyticsPeriod = "7d" | "30d" | "90d" | "all";
export interface AnalyticsQuery { period: AnalyticsPeriod; project: string; cursor?: string }
export interface AnalyticsResponse {
  window: { start: string | null; end: string };
  projects: Array<{ id: string; name: string | null; pathHint: string | null }>;
  selectedProject: string;
  tasks: { created: number; statuses: Record<string, number>; unrecordedUsageTasks: number };
  tests: { passed: number; failed: number; unknown: number };
  reviews: { approve: number; changes: number };
  usage: { started: number; finished: number; unknown: number; unavailable: number; partial: number; input: number | null; output: number | null; intervals: number; excludedIntervals: number; intervalInput: number | null; intervalOutput: number | null };
  evidence: { items: Array<{ taskId: string; title: string; kind: "task" | "test" | "review" | "usage" | "codex"; eventId: string | null; seq: number | null; observedAt: string; codex: null | { input: number | null; output: number | null; cachedInput: number | null } }>; nextCursor: string | null };
}
export function analyticsUrl(query: AnalyticsQuery): string {
  const params = new URLSearchParams({ period: query.period, project: query.project });
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  return `/api/analytics?${params}`;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const nullable = (value: unknown, check: (value: unknown) => boolean) => value === null || check(value);
const numbers = (value: Record<string, unknown>, keys: string[]) => keys.every(key => isNumber(value[key]));

/** Reject SPA fallback pages and malformed JSON before rendering the response. */
export function isAnalyticsResponse(value: unknown): value is AnalyticsResponse {
  if (!isObject(value)) return false;
  const { window, projects, selectedProject, tasks, tests, reviews, usage, evidence } = value;
  if (!isObject(window) || !nullable(window.start, isString) || !isString(window.end) || !isString(selectedProject)) return false;
  if (!Array.isArray(projects) || !projects.every(project => isObject(project) && isString(project.id) && nullable(project.name, isString) && nullable(project.pathHint, isString))) return false;
  if (!isObject(tasks) || !numbers(tasks, ["created", "unrecordedUsageTasks"]) || !isObject(tasks.statuses) || !Object.values(tasks.statuses).every(isNumber)) return false;
  if (!isObject(tests) || !numbers(tests, ["passed", "failed", "unknown"]) || !isObject(reviews) || !numbers(reviews, ["approve", "changes"])) return false;
  if (!isObject(usage) || !numbers(usage, ["started", "finished", "unknown", "unavailable", "partial", "intervals", "excludedIntervals"]) || !["input", "output", "intervalInput", "intervalOutput"].every(key => nullable(usage[key], isNumber))) return false;
  if (!isObject(evidence) || !nullable(evidence.nextCursor, isString) || !Array.isArray(evidence.items)) return false;
  const validCodex = (codex: unknown) => codex === null || isObject(codex) && ["input", "output", "cachedInput"].every(key => nullable(codex[key], isNumber));
  return evidence.items.every(item => isObject(item) && isString(item.taskId) && isString(item.title) && isString(item.kind) && ["task", "test", "review", "usage", "codex"].includes(item.kind) && nullable(item.eventId, isString) && nullable(item.seq, isNumber) && isString(item.observedAt) && validCodex(item.codex));
}
