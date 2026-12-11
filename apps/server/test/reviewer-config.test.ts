import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";
import { activeReviewerSession } from "@agent-hub/shared";
import { FakeAdapter } from "../src/agents/fake";
import { Hub } from "../src/core/hub";
import { openDb, type Db } from "../src/db";

let dir: string, repo: string, db: Db;
const hubs: Hub[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const approve = "VERDICT: approve\nFINDINGS: none";
function adapters() {
  const codex = Object.assign(new FakeAdapter(input => input.readOnly
    ? [{ type: "text_delta", text: approve }, { type: "done", ok: true }]
    : [{ type: "write", path: "change.txt", content: "change\n" }, { type: "done", ok: true }]), {
    listModels: async () => [{ id: "fixture-model", label: "Fixture", effortLevels: ["low", "medium"] as const }].map(m => ({ ...m, effortLevels: [...m.effortLevels] })),
  });
  const claude = new FakeAdapter(() => [{ type: "done", ok: false, error: "You've hit your usage limit." }]);
  return { codex, claude };
}
function hub(agents = adapters()) {
  const h = new Hub({ db, dataDir: path.join(dir, "data"), agents, maxConcurrent: 2, flushMs: 1 });
  hubs.push(h); return { h, ...agents };
}
async function paused(h: Hub) {
  const task = await h.createTask({ title: "Review fixture", workflow: "review", agent: "codex", reviewer: "claude", repoPath: repo, message: "Add a file" });
  await h.settled(task.id); expect(h.getTask(task.id).status).toBe("paused");
  return h.getTask(task.id);
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-config-")); repo = path.join(dir, "repo"); fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "README.md"), "fixture\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "fixture");
  db = openDb(path.join(dir, "fixture.db"));
});
afterEach(async () => { await Promise.all(hubs.splice(0).map(h => h.shutdown(100))); fs.rmSync(dir, { recursive: true, force: true }); });

it("switches a quota-paused reviewer to an isolated session and resumes review after restart without rerunning the author", async () => {
  const agents = adapters(); const { h } = hub(agents); const task = await paused(h);
  const old = activeReviewerSession(task)!;
  await h.shutdown(100);
  const { h: restarted } = hub(agents);
  await restarted.configureReviewer(task.id, { expectedSessionId: old.id, agent: "codex", model: "fixture-model", effort: "low", reason: "Quota exhausted", resume: true });
  await restarted.settled(task.id);
  expect(agents.codex.runs.filter(r => !r.readOnly)).toHaveLength(1);
  expect(agents.codex.runs.find(r => r.model === "fixture-model")).toMatchObject({ readOnly: true, effort: "low", threadId: undefined });
  const updated = restarted.getTask(task.id);
  expect(updated.status).toBe("idle"); expect(updated.options.quotaPause).toBeUndefined();
  expect(updated.sessions.find(s => s.id === old.id)).toMatchObject({ agent: "claude" });
  expect(activeReviewerSession(updated)).toMatchObject({ agent: "codex", model: "fixture-model" });
  expect(restarted.events(task.id).filter(e => e.type === "user_message")).toHaveLength(1);
  expect(restarted.events(task.id).find(e => e.type === "review_result")).toMatchObject({ verdict: "approve", sha: expect.any(String) });
  expect(updated.activity).toContain("Approved by Codex");
});

it.each(["requests", "source"])("does not reuse a checkpoint after changed %s", async mode => {
  const { h, codex } = hub(); const task = await paused(h);
  if (mode === "requests") h.sendMessage(task.id, "Also check another requirement");
  else fs.writeFileSync(path.join(task.cwd!, "untracked.txt"), "new source\n");
  await h.configureReviewer(task.id, { expectedSessionId: activeReviewerSession(task)!.id, agent: "codex", reason: "Continue investigation", resume: true });
  await h.settled(task.id);
  expect(codex.runs.filter(r => !r.readOnly)).toHaveLength(2);
});

it("rejects invalid model/effort and stale concurrent changes without mutating the original session", async () => {
  const { h } = hub(); const task = await paused(h);
  const input = { expectedSessionId: activeReviewerSession(task)!.id, agent: "codex" as const, reason: "Quota" };
  await expect(h.configureReviewer(task.id, { ...input, effort: "max" })).rejects.toThrow(/Specify a model/);
  await expect(h.configureReviewer(task.id, { ...input, model: "unknown" })).rejects.toThrow(/Model is unavailable/);
  await expect(h.configureReviewer(task.id, { ...input, model: "fixture-model", effort: "max" })).rejects.toThrow(/Effort/);
  expect(h.getTask(task.id).sessions).toHaveLength(2);
  const result = await Promise.allSettled([h.configureReviewer(task.id, input), h.configureReviewer(task.id, input)]);
  expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(h.getTask(task.id).sessions).toHaveLength(3);
  await expect(h.configureReviewer(task.id, input)).rejects.toThrow(/Reviewer changed/);
});

it("refuses reconfiguration while a task is active and rechecks authorization after model discovery", async () => {
  const { h, codex } = hub(); codex.hold();
  const task = await h.createTask({ title: "Running", workflow: "review", agent: "codex", repoPath: repo, message: "Add a file" });
  await expect(h.configureReviewer(task.id, { expectedSessionId: activeReviewerSession(task)!.id, agent: "codex", reason: "Change" })).rejects.toThrow(/running/);
  codex.release(); await h.settled(task.id);
  let calls = 0;
  await expect(h.configureReviewer(task.id, { expectedSessionId: activeReviewerSession(h.getTask(task.id))!.id, agent: "codex", reason: "Change" }, () => {
    if (++calls > 1) throw new Error("Turn ended");
  })).rejects.toThrow("Turn ended");
  expect(h.getTask(task.id).sessions).toHaveLength(2);
});

it("provides every prior review finding to a replacement reviewer", async () => {
  const agents = adapters();
  agents.codex = Object.assign(new FakeAdapter((input, n) => input.readOnly
    ? [{ type: "text_delta", text: approve }, { type: "done", ok: true }]
    : [{ type: "write", path: "change.txt", content: `revision ${n}\n` }, { type: "done", ok: true }]), {
    listModels: async () => [{ id: "fixture-model", label: "Fixture", effortLevels: ["low" as const] }],
  });
  agents.claude = new FakeAdapter((_input, n) => n <= 2
    ? [{ type: "text_delta", text: `VERDICT: changes\nFINDINGS:\n- [low] Finding number ${n}` }, { type: "done", ok: true }]
    : [{ type: "done", ok: false, error: "You've hit your usage limit." }]);
  const { h, codex } = hub(agents); const task = await paused(h);
  await h.configureReviewer(task.id, { expectedSessionId: activeReviewerSession(task)!.id, agent: "codex", reason: "Quota", resume: true });
  await h.settled(task.id);
  const prompt = codex.runs.find(r => r.readOnly)!.prompt;
  expect(prompt).toContain("Finding number 1");
  expect(prompt).toContain("Finding number 2");
});

it("retains no-progress stops after reviewer resume and does not reuse a stopped checkpoint", async () => {
  const agents = adapters();
  agents.codex = Object.assign(new FakeAdapter(input => input.readOnly
    ? [{ type: "text_delta", text: "VERDICT: changes\nFINDINGS:\n- [low] Verify the unchanged implementation" }, { type: "done", ok: true }]
    : [{ type: "write", path: "change.txt", content: "change\n" }, { type: "done", ok: true }]), {
    listModels: async () => [{ id: "fixture-model", label: "Fixture", effortLevels: ["low" as const] }],
  });
  const { h, codex } = hub(agents);
  const task = await paused(h);
  const configure = () => h.configureReviewer(task.id, {
    expectedSessionId: activeReviewerSession(h.getTask(task.id))!.id,
    agent: "codex", model: "fixture-model", effort: "low", reason: "Continue the review", resume: true,
  });
  await configure(); await h.settled(task.id);
  expect(codex.runs.filter(r => !r.readOnly)).toHaveLength(2);
  expect(codex.runs.filter(r => r.readOnly)).toHaveLength(1);
  const resumedCheckpoint = h.events(task.id).filter(e => e.type === "review_checkpoint").at(-1);
  expect(resumedCheckpoint).toMatchObject({ progress: { version: 1, sourceTree: expect.any(String), contextHash: expect.any(String) } });
  expect(h.events(task.id).filter(e => e.type === "review_no_progress")).toHaveLength(1);
  await configure(); await h.settled(task.id);
  expect(codex.runs.filter(r => !r.readOnly)).toHaveLength(4);
  expect(h.events(task.id).filter(e => e.type === "review_no_progress")).toHaveLength(2);
});
