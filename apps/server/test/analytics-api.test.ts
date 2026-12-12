import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import type { analyticsResponse } from "../src/core/analytics";
type AnalyticsResponse = ReturnType<typeof analyticsResponse>;
import { FakeAdapter } from "../src/agents/fake";
import { Hub } from "../src/core/hub";
import { TaskListProjection } from "../src/core/task-list";
import { openDb, schema, type Db } from "../src/db";

let root: string, db: Db, hub: Hub, app: ReturnType<typeof createApp>;
const fake = new FakeAdapter();
const auth = { authorization: "Bearer analytics-test" };
const stamp = "2026-01-15T00:00:00.000Z";
function open() {
  db = openDb(path.join(root, "db.sqlite"));
  hub = new Hub({ db, dataDir: root, agents: { claude: fake, codex: fake }, maxConcurrent: 1 });
  app = createApp(hub, "analytics-test", undefined, undefined, undefined, { remoteToken: "remote-test" });
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-api-")); open(); });
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await hub.shutdown(100); (db as Db & { $client: Database.Database }).$client.close(); fs.rmSync(root, { recursive: true, force: true }); });
function insertTask(id: string, options: object = {}, workspace: object | null = null) {
  db.insert(schema.tasks).values({ id, title: id, workflow: "chat", status: "done", options, workspace, createdAt: stamp, updatedAt: stamp }).run();
}
function insertEvent(taskId: string, seq: number, type: string, payload: object) {
  db.insert(schema.events).values({ id: `${taskId}-${seq}`, taskId, seq, type, payload, createdAt: stamp }).run();
}
const get = (query = "?period=all") => app.request(`/api/analytics${query}`, { headers: auth });

it("enforces authentication and selectors, returns a fixed window and excludes remote credentials", async () => {
  expect((await app.request("/api/analytics")).status).toBe(401);
  expect((await app.request("/api/analytics", { headers: { authorization: "Bearer remote-test" } })).status).toBe(403);
  for (const query of ["?period=1d", "?project=absent", "?cursor=bad"]) expect((await get(query)).status).toBe(400);
  const response = await get("");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json() as AnalyticsResponse;
  expect(data.selectedProject).toBe("all");
  expect(Date.parse(data.window.end) - Date.parse(data.window.start!)).toBe(30 * 86400000);
  expect(data.projects).toContainEqual({ id: "other", name: null, pathHint: null });
});

it("groups inherited projects, pages safe evidence, and reflects deletion after reopening the database", async () => {
  const project = path.join(root, "project");
  insertTask("parent", {}, { repoPath: project, state: "discarded" });
  insertTask("child", { reportsTo: "parent" });
  insertTask("other");
  for (let i = 1; i <= 55; i++) insertEvent("child", i, "test_result", { exitCode: i % 2, output: "secret output", command: "secret command", operationId: "pr" });
  insertEvent("other", 1, "review_result", { verdict: "changes", findings: [{ message: "secret finding" }] });
  const projectQuery = `?period=all&project=${encodeURIComponent(project)}`;
  const first = await (await get(projectQuery)).json() as AnalyticsResponse;
  expect(first.tasks).toMatchObject({ created: 2, unrecordedUsageTasks: 2 });
  expect(first.tests).toMatchObject({ passed: 27, failed: 28 });
  expect(first.evidence.items).toHaveLength(50);
  expect(JSON.stringify(first)).not.toContain("secret");
  const second = await (await get(`${projectQuery}&cursor=${first.evidence.nextCursor}`)).json() as AnalyticsResponse;
  expect(second.window).toEqual(first.window);
  expect(second.evidence.items).toHaveLength(7);
  expect(second.evidence.nextCursor).toBeNull();
  expect(new Set([...first.evidence.items, ...second.evidence.items].map((item: { eventId: string | null; taskId: string }) => `${item.taskId}:${item.eventId}`)).size).toBe(57);
  const other = await (await get("?period=all&project=other")).json() as AnalyticsResponse;
  expect(other.tasks.created).toBe(1);
  expect(other.reviews.changes).toBe(1);
  await hub.deleteTask("child");
  await hub.shutdown(100);
  (db as Db & { $client: Database.Database }).$client.close();
  open();
  const after = await (await get(projectQuery)).json() as AnalyticsResponse;
  expect(after.tasks.created).toBe(1);
  expect(after.tests).toEqual({ passed: 0, failed: 0, unknown: 0 });
});

it("returns individual unverified Codex observations without summing raw values", async () => {
  insertTask("codex");
  const counters = { input: 100, output: 40, cachedInput: 20, cacheWriteInput: null, reasoningOutput: null };
  const observation = { source: "codex.turn.completed.usage", inputSemantics: "unknown", models: [{ counters }], threadAggregate: { counters } };
  insertEvent("codex", 1, "invocation_finished", { endedAt: stamp, usage: { observation, previousObservation: null, models: [{ counters }], counters, inputInclusiveCache: 100, availability: "recorded", partial: true } });
  const data = await (await get()).json() as AnalyticsResponse;
  expect(data.usage).toMatchObject({ input: null, output: null, finished: 1, partial: 1 });
  expect(data.evidence.items).toContainEqual({ taskId: "codex", title: "codex", kind: "codex", eventId: "codex-1", seq: 1, observedAt: stamp, codex: { input: 100, output: 40, cachedInput: 20 } });
});


it("omits a task deleted while project discovery is pending, including on a later evidence page", async () => {
  insertTask("kept");
  insertTask("removed");
  for (let i = 1; i <= 55; i++) insertEvent("kept", i, "test_result", { exitCode: 0 });
  insertEvent("removed", 1, "review_result", { verdict: "changes" });
  const first = await (await get()).json() as AnalyticsResponse;
  expect(first.evidence.nextCursor).not.toBeNull();
  const original = TaskListProjection.prototype.list;
  vi.spyOn(TaskListProjection.prototype, "list").mockImplementation(async function (this: TaskListProjection) {
    const result = await original.call(this);
    await hub.deleteTask("removed");
    return result;
  });
  const response = await get(`?period=all&cursor=${first.evidence.nextCursor}`);
  expect(response.status).toBe(200);
  const page = await response.json() as AnalyticsResponse;
  expect(page.tasks.created).toBe(1);
  expect(page.reviews.changes).toBe(0);
  expect(page.evidence.items.every(item => item.taskId === "kept")).toBe(true);
});

it("returns retained task data when deletion happens during the first analytics request", async () => {
  insertTask("kept");
  insertTask("removed");
  insertEvent("removed", 1, "test_result", { exitCode: 0 });
  const original = TaskListProjection.prototype.list;
  vi.spyOn(TaskListProjection.prototype, "list").mockImplementation(async function (this: TaskListProjection) {
    const result = await original.call(this);
    await hub.deleteTask("removed");
    return result;
  });
  const response = await get();
  expect(response.status).toBe(200);
  const data = await response.json() as AnalyticsResponse;
  expect(data.tasks.created).toBe(1);
  expect(data.tests.passed).toBe(0);
  expect(data.evidence.items.map(item => item.taskId)).toEqual(["kept"]);
});


it("fixes the window before project discovery so tasks created during discovery are outside it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
  insertTask("existing");
  const original = TaskListProjection.prototype.list;
  const spy = vi.spyOn(TaskListProjection.prototype, "list").mockImplementation(async function (this: TaskListProjection) {
    const result = await original.call(this);
    vi.setSystemTime(new Date("2026-03-01T00:00:01.000Z"));
    const createdAt = new Date().toISOString();
    db.insert(schema.tasks).values({ id: "new", title: "new", workflow: "chat", status: "done", options: {}, createdAt, updatedAt: createdAt }).run();
    db.insert(schema.events).values({ id: "new-event", taskId: "new", seq: 1, type: "test_result", payload: { exitCode: 0 }, createdAt }).run();
    return result;
  });
  const first = await (await get()).json() as AnalyticsResponse;
  expect(first.window.end).toBe("2026-03-01T00:00:00.000Z");
  expect(first.tasks.created).toBe(1);
  expect(first.tests.passed).toBe(0);
  expect(first.evidence.items.every(item => item.taskId !== "new")).toBe(true);
  spy.mockRestore();
  vi.setSystemTime(new Date("2026-03-01T00:00:02.000Z"));
  const next = await (await get()).json() as AnalyticsResponse;
  expect(next.tasks.created).toBe(2);
  expect(next.tests.passed).toBe(1);
  expect(next.evidence.items.some(item => item.taskId === "new")).toBe(true);
});
