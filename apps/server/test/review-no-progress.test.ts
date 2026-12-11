import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAdapter, type FakeStep } from "../src/agents/fake";
import type { AgentRunInput } from "../src/agents/types";
import { Hub } from "../src/core/hub";
import { openDb, type Db } from "../src/db";
import { schema } from "../src/db";
import { eq } from "drizzle-orm";
import type { Task, TaskEvent, TaskEventPayload } from "@agent-hub/shared";
import { PlannerDispatch, type PlannerDispatchDeps } from "../src/core/planner-dispatch";

let root: string, repo: string, db: Db;
const hubs: Hub[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const approve = "VERDICT: approve\nFINDINGS: none";
const changes = "VERDICT: changes\nFINDINGS:\n- [high] change.txt:1 - Fix the failing behavior";
const reply = (text: string, writes: Record<string, string> = {}): FakeStep[] => [
  ...Object.entries(writes).map(([file, content]) => ({ type: "write" as const, path: file, content })),
  { type: "text_delta", text }, { type: "done", ok: true },
];
const evidence = (output: string): FakeStep[] => [
  { type: "tool_start", callId: "probe", name: "shell", input: "check-behavior", sideEffect: "shell" },
  { type: "tool_end", callId: "probe", output, isError: false },
];
function makeHub(author: FakeAdapter, reviewer: FakeAdapter, database = db) {
  const hub = new Hub({ db: database, dataDir: path.join(root, "data"), agents: { claude: author, codex: reviewer }, maxConcurrent: 2, flushMs: 1 });
  hubs.push(hub); return hub;
}
function reviewAdapter(verdict: (input: AgentRunInput, round: number) => string = () => changes) {
  let rounds = 0;
  return new FakeAdapter(input => reply(input.toolsDisabled ? '{"hunks":[]}' : verdict(input, ++rounds)));
}
const create = (hub: Hub, extra: object = {}) => hub.createTask({ title: "Progress fixture", workflow: "review", agent: "claude", reviewer: "codex", repoPath: repo, message: "Fix the behavior", ...extra });
const reviewRuns = (adapter: FakeAdapter) => adapter.runs.filter(input => !input.toolsDisabled);
const stops = (hub: Hub, task: string) => hub.events(task).filter(event => event.type === "review_no_progress");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-review-progress-"));
  repo = path.join(root, "repo"); fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.test");
  fs.writeFileSync(path.join(repo, "README.md"), "fixture\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "initial");
  db = openDb(path.join(root, "fixture.db"));
});
afterEach(async () => {
  await Promise.all(hubs.splice(0).map(hub => hub.shutdown(100)));
  vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true });
});

describe("review no-progress stops", () => {
  it("stops before a repeated rejected review and preserves durable provenance", async () => {
    const author = new FakeAdapter((_input, n) => reply(n === 1 ? "Implemented" : "Fixed everything", n === 1 ? { "change.txt": "broken\n" } : {}));
    const reviewer = reviewAdapter(); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(author.runs).toHaveLength(2); expect(reviewRuns(reviewer)).toHaveLength(1);
    const history = hub.events(task.id);
    expect(stops(hub, task.id)).toEqual([expect.objectContaining({
      type: "review_no_progress", round: 2, reason: "review_changes", testEventId: null,
      checkpointId: history.find(event => event.type === "review_checkpoint")!.id,
      reviewEventId: history.find(event => event.type === "review_result")!.id,
      sourceTree: git(task.cwd!, "rev-parse", "HEAD^{tree}"),
    })]);
    expect(hub.getTask(task.id)).toMatchObject({ status: "idle", activity: expect.stringContaining("Review stopped") });
    expect(hub.getTask(task.id).activity).not.toMatch(/Approved|tests pass/);
  });

  it("distinguishes a post-approval test failure without reviewing unchanged code again", async () => {
    const author = new FakeAdapter((_input, n) => reply("Done", n === 1 ? { "change.txt": "broken\n" } : {}));
    const reviewer = reviewAdapter(() => approve); const hub = makeHub(author, reviewer);
    const task = await create(hub, { testCommand: "exit 1" }); await hub.settled(task.id);
    const tests = hub.events(task.id).filter(event => event.type === "test_result");
    expect(tests).toHaveLength(1); expect(tests[0]).toMatchObject({ exitCode: 1 });
    expect(reviewRuns(reviewer)).toHaveLength(1);
    expect(stops(hub, task.id)).toEqual([expect.objectContaining({ reason: "tests_failed", testEventId: tests[0]!.id })]);
    expect(hub.getTask(task.id).activity).not.toMatch(/Approved|tests pass/);
  });

  it("reviews real source changes normally", async () => {
    const author = new FakeAdapter((_input, n) => reply("Done", { "change.txt": n === 1 ? "broken\n" : "fixed\n" }));
    const reviewer = reviewAdapter((_input, n) => n === 1 ? changes : approve); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(reviewRuns(reviewer)).toHaveLength(2); expect(stops(hub, task.id)).toEqual([]);
    expect(hub.getTask(task.id).activity).toContain("Approved");
  });

  it("reviews new tool evidence even when source stays unchanged", async () => {
    const author = new FakeAdapter((_input, n) => n === 1 ? reply("Implemented", { "change.txt": "same\n" }) : [...evidence("New diagnostic evidence"), ...reply("See evidence")]);
    const reviewer = reviewAdapter((_input, n) => n === 1 ? changes : approve); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(reviewRuns(reviewer)).toHaveLength(2); expect(stops(hub, task.id)).toEqual([]);
  });

  it("does not treat repeated tool observations as progress", async () => {
    const author = new FakeAdapter((_input, n) => [...evidence("Same failing test"), ...reply("Done", n === 1 ? { "change.txt": "same\n" } : {})]);
    const reviewer = reviewAdapter(); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(reviewRuns(reviewer)).toHaveLength(1); expect(stops(hub, task.id)).toHaveLength(1);
  });

  it("does not stop on an unverifiable source", async () => {
    const author = new FakeAdapter((input, n) => {
      if (n === 2) git(input.cwd, "update-index", "--assume-unchanged", "change.txt");
      return reply("Done", n === 1 ? { "change.txt": "same\n" } : {});
    });
    const reviewer = reviewAdapter((_input, n) => n === 1 ? changes : approve); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(reviewRuns(reviewer)).toHaveLength(2); expect(stops(hub, task.id)).toEqual([]);
  });

  it("does not count a synthetic empty commit as progress", async () => {
    const author = new FakeAdapter((input, n) => {
      if (n === 2) git(input.cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "metadata only");
      return reply("Done", n === 1 ? { "change.txt": "same\n" } : {});
    });
    const reviewer = reviewAdapter(); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(reviewRuns(reviewer)).toHaveLength(1); expect(stops(hub, task.id)).toHaveLength(1);
  });

  it("reviews edits outside the supplied diff prefix", async () => {
    const author = new FakeAdapter((_input, n) => reply("Done", n === 1
      ? { "large.txt": "x".repeat(90_000) + "\n", "z.txt": "a\n" } : { "z.txt": "b\n" }));
    const reviewer = reviewAdapter((_input, n) => n === 1 ? changes : approve); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(reviewRuns(reviewer)).toHaveLength(2); expect(stops(hub, task.id)).toEqual([]);
    expect(reviewRuns(reviewer)[0]!.prompt).toContain("diff truncated");
  });

  it("preserves a stop on restart without replay and permits an explicit user continuation", async () => {
    const author = new FakeAdapter((_input, n) => reply("Done", n === 1 ? { "change.txt": "same\n" } : {}));
    let allow = false; const reviewer = reviewAdapter(() => allow ? approve : changes); const hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    const stop = stops(hub, task.id)[0]; expect(stop).toBeDefined();
    await hub.shutdown(100);
    const restarted = makeHub(author, reviewer, openDb(path.join(root, "fixture.db")));
    expect(stops(restarted, task.id)).toEqual([stop]);
    expect(restarted.getTask(task.id).activity).toContain("Review stopped");
    expect(author.runs).toHaveLength(2); expect(reviewRuns(reviewer)).toHaveLength(1);
    allow = true; restarted.sendMessage(task.id, "Continue and reassess the finding"); await restarted.settled(task.id);
    expect(author.runs).toHaveLength(3); expect(reviewRuns(reviewer)).toHaveLength(2);
    expect(restarted.getTask(task.id).activity).toContain("Approved");
  });

  it("does not record a no-progress decision when the author is cancelled", async () => {
    let author!: FakeAdapter;
    author = new FakeAdapter((_input, n) => {
      if (n === 2) author.hold(0);
      return reply("Done", n === 1 ? { "change.txt": "same\n" } : {});
    });
    const reviewer = reviewAdapter(); const hub = makeHub(author, reviewer);
    const task = await create(hub);
    await vi.waitFor(() => expect(author.runs).toHaveLength(2)); hub.stop(task.id); await hub.settled(task.id);
    expect(stops(hub, task.id)).toEqual([]); expect(reviewRuns(reviewer)).toHaveLength(1);
  });

  it("reviews a changed rule snapshot without a source edit", async () => {
    let hub!: Hub;
    const author = new FakeAdapter((input, n) => {
      if (n === 2) {
        const task = hub.listTasks().find(task => task.cwd === input.cwd)!;
        db.update(schema.tasks).set({ options: { ...task.options, appliedRules: [
          { tag: "review-rules", sha256: "fixture", text: "Check the additional constraint", roles: ["reviewer"] },
        ] } }).where(eq(schema.tasks.id, task.id)).run();
      }
      return reply("Done", n === 1 ? { "change.txt": "same\n" } : {});
    });
    const reviewer = reviewAdapter((_input, n) => n === 1 ? changes : approve); hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(stops(hub, task.id)).toEqual([]); expect(reviewRuns(reviewer)).toHaveLength(2);
    expect(reviewRuns(reviewer)[1]!.systemPrompt).toContain("Check the additional constraint");
  });

  it("retains review when a new user requirement arrives and consumes queued continuation once", async () => {
    let hub!: Hub;
    const author = new FakeAdapter((input, n) => {
      if (n === 2) hub.sendMessage(hub.listTasks().find(task => task.cwd === input.cwd)!.id, "Also check the updated requirement");
      return reply("Done", n === 1 ? { "change.txt": "same\n" } : {});
    });
    const reviewer = reviewAdapter((_input, n) => n === 1 ? changes : approve); hub = makeHub(author, reviewer);
    const task = await create(hub); await hub.settled(task.id);
    expect(stops(hub, task.id)).toEqual([]);
    expect(author.runs).toHaveLength(3); expect(reviewRuns(reviewer)).toHaveLength(3);
    expect(reviewRuns(reviewer)[1]!.prompt).toContain("Also check the updated requirement");
  });

  it.each([false, true])("reports a stop without reusing approval, including test failure=%s", async failedTest => {
    const author = new FakeAdapter((_input, n) => reply("Done", n === 1 ? { "change.txt": "same\n" } : {}));
    const reviewer = reviewAdapter(() => failedTest ? approve : changes); const hub = makeHub(author, reviewer);
    const task = await create(hub, failedTest ? { testCommand: "exit 1" } : {}); await hub.settled(task.id);
    const parent = { id: "parent", workflow: "plan", options: {}, sessions: [] } as unknown as Task;
    const worker = { ...hub.getTask(task.id), options: { ...hub.getTask(task.id).options, reportsTo: parent.id } };
    const parentEvents: TaskEvent[] = [];
    const queued: string[] = [];
    const dispatch = new PlannerDispatch({
      listTasks: () => [parent, worker],
      events: (id: string) => id === parent.id ? parentEvents : hub.events(id),
      append: (id: string, sessionId: string | null, payload: TaskEventPayload) => {
        const event = { ...payload, id: "report", taskId: id, sessionId, seq: 1, createdAt: "" } as TaskEvent;
        parentEvents.push(event); return event;
      },
      findingHistory: () => [], transaction: (action: () => void) => action(),
      hasQueuedEvent: () => false, insertQueuedMessage: (message: { text: string }) => queued.push(message.text),
      recovering: () => true,
    } as unknown as PlannerDispatchDeps);
    dispatch.deliverReport(worker, hub.events(task.id).at(-1)!.seq, "changes_requested");
    expect(parentEvents[0]).toMatchObject({ type: "task_report", report: {
      outcome: "changes_requested", rounds: 2, lastVerdict: null, test: failedTest ? "failed" : "none",
      reviewStop: { reason: failedTest ? "tests_failed" : "review_changes", eventId: stops(hub, task.id)[0]!.id },
    } });
    expect(queued[0]).toContain("It is not approval or passing validation");
  });
});
