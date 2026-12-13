import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeAdapter, type FakeStep } from "../src/agents/fake";
import type { AgentRunInput } from "../src/agents/types";
import { Hub } from "../src/core/hub";
import { openDb, type Db } from "../src/db";
import { readRepoSettings } from "../src/core/repo-settings";
import { configuredAgents, withAgentFallback } from "../src/core/agent-fallback";
import { createApp } from "../src/app";
let root: string, repo: string, db: Db;
const hubs: Hub[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-")); repo = path.join(root, "repo"); fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "Initial");
  db = openDb(path.join(root, "hub.db"));
});
afterEach(async () => { await Promise.all(hubs.splice(0).map(hub => hub.shutdown(100))); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
const explanation = (input: AgentRunInput): FakeStep[] => [{ type: "done", ok: true, output: {
  hunks: [...input.prompt.matchAll(/^Hunk id: (.+)$/gm)].map(match => ({ id: JSON.parse(match[1]!), explanation: "Local explanation" })),
} }];
const turn = (input: AgentRunInput, n: number, text: string, writes: Record<string, string> = {}): FakeStep[] => [
  { type: "thread", threadId: input.threadId ?? `local-thread-${n}` },
  ...Object.entries(writes).map(([file, content]) => ({ type: "write" as const, path: file, content })),
  { type: "text_start" }, { type: "text_delta", text }, { type: "done", ok: true },
];
function makeHub(local?: FakeAdapter, reviewer = new FakeAdapter(), author = new FakeAdapter()) {
  const hub = new Hub({ db, dataDir: path.join(root, "data"), maxConcurrent: 4, flushMs: 1,
    agents: { claude: reviewer, codex: author, ...(local ? { local } : {}) } }); hubs.push(hub); return hub;
}
it("does not advertise or dispatch a local provider when unconfigured", async () => {
  const hub = makeHub(); expect(await hub.models()).not.toHaveProperty("local"); expect(await hub.quota()).not.toHaveProperty("local");
  await expect(hub.createTask({ workflow: "chat", title: "", agent: "local", repoPath: repo, message: "hello" })).rejects.toThrow(/not connected/);
  expect(hub.listTasks()).toEqual([]);
});
it("advertises configured models through the API and exposes local quota as unavailable", async () => {
  const local = Object.assign(new FakeAdapter(), { listModels: async () => [{ id: "fixture/model", label: "Fixture" }], quotaMode: "none" as const });
  local.quotaScript = async () => ({ status: "unavailable", windows: [] }); const hub = makeHub(local);
  const app = createApp(hub, "fixture-token"); const response = await app.request("/api/models", { headers: { Authorization: "Bearer fixture-token" } });
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ local: [{ id: "fixture/model" }] });
  expect((await hub.quota()).local).toMatchObject({ status: "unavailable", windows: [] });
  await hub.quota(); expect(local.quotaCalls).toBe(1);
});
it("persists a local chat thread and resumes it after Hub recreation with a structured-output contract", async () => {
  const local = new FakeAdapter((input, n) => turn(input, n, "reply")); const hub = makeHub(local);
  const task = await hub.createTask({ title: "", workflow: "chat", agent: "local", repoPath: repo, message: "hello", outputSchema: { type: "object" } });
  await hub.settled(task.id); const thread = hub.getTask(task.id).sessions[0]!.sdkThreadId; expect(thread).toBe("local-thread-1");
  await hub.shutdown(); const nextLocal = new FakeAdapter((input, n) => turn(input, n, "follow-up")); const next = makeHub(nextLocal);
  next.sendMessage(task.id, "continue"); await next.settled(task.id);
  expect(nextLocal.runs[0]).toMatchObject({ threadId: thread, outputSchema: { type: "object" }, role: "main" });
  expect(next.events(task.id).filter(event => event.type === "agent_text").map(event => event.text)).toContain("follow-up");
});
it("creates local plan and implement tasks with the correct workspace permissions and Hub-owned commit", async () => {
  const local = new FakeAdapter((input, n) => input.toolsDisabled ? explanation(input) : turn(input, n, "finished", input.readOnly ? {} : { "added.txt": "new\n" })); const hub = makeHub(local);
  const plan = await hub.createTask({ title: "", workflow: "plan", agent: "local", repoPath: repo, message: "plan" }); await hub.settled(plan.id);
  expect(local.runs[0]).toMatchObject({ readOnly: true, role: "main" });
  const task = await hub.createTask({ title: "", workflow: "implement", agent: "local", repoPath: repo, message: "implement" }); await hub.settled(task.id);
  const current = hub.getTask(task.id); expect(current.workspace?.state).toBe("active");
  expect(fs.existsSync(path.join(repo, "added.txt"))).toBe(false);
  expect(git(current.cwd!, "log", "-1", "--format=%s")).not.toBe("Initial");
  expect(hub.events(task.id).some(event => event.type === "diff_snapshot")).toBe(true);
});
it("completes a multi-round local-author/cloud-reviewer workflow with Hub commits and trusted tests", async () => {
  const author = new FakeAdapter((input, n) => input.toolsDisabled ? explanation(input) : turn(input, n, "implemented", { "answer.txt": n === 1 ? "wrong\n" : "right\n" }));
  const reviewer: FakeAdapter = new FakeAdapter((input, n): FakeStep[] => turn(input, n, input.toolsDisabled ? "summary" : reviewer.runs.filter(run => !run.toolsDisabled).length === 1
    ? "VERDICT: changes\nFINDINGS:\n- [high] answer.txt:1 - Incorrect value" : "VERDICT: approve\nFINDINGS:\n"));
  const hub = makeHub(author, reviewer);
  const task = await hub.createTask({ title: "", workflow: "review", agent: "local", reviewer: "claude", repoPath: repo, message: "write right",
    testCommand: "node -e \"if(require('node:fs').readFileSync('answer.txt','utf8').trim()!=='right')process.exit(1)\"" });
  await hub.settled(task.id);
  expect(author.runs.filter(run => !run.toolsDisabled)).toHaveLength(2);
  expect(reviewer.runs.filter(run => !run.toolsDisabled).every(run => run.readOnly && run.role === "reviewer")).toBe(true);
  expect(hub.events(task.id).filter(event => event.type === "review_result").map(event => event.verdict)).toEqual(["changes", "approve"]);
  expect(hub.events(task.id).find(event => event.type === "test_result")).toMatchObject({ exitCode: 0 });
  expect(git(hub.getTask(task.id).cwd!, "status", "--porcelain")).toBe("");
  expect(reviewer.runs.filter(run => run.toolsDisabled)).toHaveLength(0);
  expect((await hub.explanations(task.id)).event).toMatchObject({ writtenBy: "local", items: [expect.any(Object)] });
});

it("keeps automatic and regenerated explanations local with the author's model, despite a cloud explainer setting", async () => {
  vi.stubEnv("AGENT_HUB_EXPLAIN_AGENT", "codex");
  const local = Object.assign(new FakeAdapter((input, n) => input.toolsDisabled ? explanation(input)
    : turn(input, n, "implemented", { "answer.txt": "right\n" })), {
    listModels: async () => [{ id: "fixture/model", label: "Fixture" }],
  });
  const cloud = new FakeAdapter(); const hub = makeHub(local, cloud, cloud);
  const task = await hub.createTask({ title: "", workflow: "implement", agent: "local", model: "fixture/model", repoPath: repo, message: "write right" });
  await hub.settled(task.id);
  hub.regenerateExplanations(task.id); await hub.settled(task.id);
  expect(cloud.runs).toHaveLength(0);
  const calls = hub.usageCalls(task.id).calls;
  expect(calls.map(call => [call.provider, call.purpose])).toEqual([
    ["local", "workflow"], ["local", "diff_explanation"], ["local", "diff_explanation"],
  ]);
  for (const run of local.runs.filter(run => run.toolsDisabled)) {
    expect(run).toMatchObject({ readOnly: true, toolsDisabled: true, model: "fixture/model", outputSchema: { type: "object" } });
    expect(run.mcp).toBeUndefined(); expect(run.threadId).toBeUndefined(); expect(run.effort).toBeUndefined();
  }
  expect((await hub.explanations(task.id)).event).toMatchObject({ writtenBy: "local", items: [expect.any(Object)] });
});

it.each(["inference", "missing output", "unknown IDs"])("does not spend cloud inference after local explanation failure: %s", async failure => {
  vi.stubEnv("AGENT_HUB_EXPLAIN_AGENT", "codex");
  const local = new FakeAdapter((input, n): FakeStep[] => !input.toolsDisabled ? turn(input, n, "implemented", { "answer.txt": "right\n" })
    : failure === "inference" ? [{ type: "done", ok: false, error: "usage limit reached" }]
    : [{ type: "done", ok: true, ...(failure === "unknown IDs" ? { output: { hunks: [{ id: "unknown", explanation: "invalid" }] } } : {}) }]);
  const cloud = new FakeAdapter(); const hub = makeHub(local, cloud, cloud);
  const task = await hub.createTask({ title: "", workflow: "implement", agent: "local", repoPath: repo, message: "write right" });
  await hub.settled(task.id);
  expect(cloud.runs).toHaveLength(0); expect(local.runs.filter(run => run.toolsDisabled)).toHaveLength(1);
  expect(hub.getTask(task.id).status).toBe("idle");
  const event = (await hub.explanations(task.id)).event;
  expect(event).toMatchObject({ error: expect.any(String) });
  expect(event?.writtenBy).toBe(failure === "unknown IDs" ? "local" : undefined);
  expect(hub.usageCalls(task.id).calls.every(call => call.provider === "local")).toBe(true);
});
it("allows local reviewers and worker overrides while keeping unsupported effort out", async () => {
  const local = Object.assign(new FakeAdapter((input, n) => turn(input, n, "VERDICT: approve\nFINDINGS:\n")), { listModels: async () => [{ id: "fixture/model", label: "Fixture" }] });
  const author = new FakeAdapter((input, n) => turn(input, n, "written", { "reviewed.txt": "change\n" }));
  const hub = makeHub(local, new FakeAdapter(), author); await expect(hub.validateWorkerOverrides({ agent: "local", model: "fixture/model" })).resolves.toBeUndefined();
  await expect(hub.validateWorkerOverrides({ agent: "local", model: "fixture/model", effort: "high" })).rejects.toThrow(/Effort/);
  const task = await hub.createTask({ title: "", workflow: "review", agent: "codex", reviewer: "local", repoPath: repo, message: "review" }); await hub.settled(task.id);
  expect(hub.getTask(task.id).sessions.find(session => session.role === "reviewer")?.agent).toBe("local");
  expect(local.runs.some(run => run.role === "reviewer" && run.readOnly)).toBe(true);
  expect(hub.events(task.id).find(event => event.type === "review_result")).toMatchObject({ verdict: "approve" });
});
it("rejects local images, unknown models and unsupported workflows before creating a task", async () => {
  const local = Object.assign(new FakeAdapter(), { listModels: async () => [{ id: "fixture/model", label: "Fixture" }] }); const hub = makeHub(local);
  for (const extra of [{ workflow: "video" as const }, { model: "unknown" }, { images: [{ mime: "image/png", data: "iVBORw0KGgo=" }] }]) {
    await expect(hub.createTask({ title: "", workflow: "chat", agent: "local", repoPath: repo, message: "hello", ...extra })).rejects.toThrow();
  }
  expect(hub.listTasks()).toHaveLength(0);
});
it("accepts explicit repository local defaults and never silently falls back from local to cloud", async () => {
  fs.writeFileSync(path.join(root, "repos.json"), JSON.stringify({ [repo]: { agents: { author: { agent: "local", model: "fixture/model" } } } }));
  expect(readRepoSettings(root, repo)?.agents?.author).toMatchObject({ agent: "local", model: "fixture/model" });
  expect(configuredAgents({ claude: {}, codex: {}, local: {} })).toEqual(["claude", "codex"]);
  const calls: string[] = [];
  await expect(withAgentFallback("local", ["local", "claude"], { quota: async () => undefined }, new AbortController().signal,
    async choice => { calls.push(choice.agent); throw new Error("quota exceeded"); })).rejects.toThrow("quota exceeded");
  expect(calls).toEqual(["local"]);
});
