import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { activeReviewerSession } from "@agent-hub/shared";
import { FakeAdapter, type FakeStep } from "../src/agents/fake";
import { Hub } from "../src/core/hub";
import { openDb } from "../src/db";
import { reviewerHandoff } from "../src/core/review-handoff";

const roots: string[] = [], hubs: Hub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map(hub => hub.shutdown(100)));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it("keeps full requirements/diffs and bootstraps distinct historical findings once across reviewer replacement and restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-context-")); roots.push(root);
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", encoding: "utf8" });
  git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "file.txt"), "base\n"); git("add", "."); git("commit", "-m", "Fixture");
  const author = new FakeAdapter((input, n) => input.toolsDisabled ? [{ type: "done", ok: true, output: {
    hunks: [...input.prompt.matchAll(/^Hunk id: (.+)$/gm)].map(match => ({ id: JSON.parse(match[1]!), explanation: "Local explanation" })),
  } }] : [
    { type: "thread", threadId: input.threadId ?? "author-thread" },
    { type: "write", path: "file.txt", content: `revision ${n}\n` }, { type: "done", ok: true },
  ]);
  const previous = new FakeAdapter((input, n) => [
    { type: "thread", threadId: input.threadId ?? "previous-thread" },
    { type: "text_delta", text: `VERDICT: changes\nFINDINGS:\n- [high] file.txt:1 - ${n === 1 ? "resolved-old-finding" : "current-finding"}` },
    { type: "done", ok: true },
  ]);
  let reviews = 0;
  const next = new FakeAdapter((input): FakeStep[] => {
    if (input.toolsDisabled) return [{ type: "text_delta", text: '{"hunks":[]}' }, { type: "done", ok: true }];
    reviews++;
    expect(input.prompt).toContain("Keep every original acceptance criterion.");
    expect(input.prompt).toContain("+revision");
    expect(input.systemPrompt).toContain("VERDICT: approve | changes");
    expect(input.systemPrompt).toContain("FINDINGS: none");
    expect(input.systemPrompt).toContain("Preserve mandatory repository reads and checks");
    return [{ type: "thread", threadId: input.threadId ?? "next-thread" },
      { type: "text_delta", text: reviews === 1 ? "VERDICT: changes\nFINDINGS:\n- [high] file.txt:1 - new-finding" : "VERDICT: approve\nFINDINGS: none" },
      { type: "done", ok: true }];
  });
  const db = openDb(path.join(root, "hub.db"));
  const create = () => {
    const hub = new Hub({ db, dataDir: path.join(root, "data"), maxConcurrent: 1,
      agents: { local: author, codex: previous, claude: next }, flushMs: 1 }); hubs.push(hub); return hub;
  };
  const hub = create();
  const task = await hub.createTask({ title: "Context fixture", workflow: "review", agent: "local", reviewer: "codex",
    repoPath: repo, message: "Keep every original acceptance criterion.", maxRounds: 2 });
  await hub.settled(task.id);
  expect(author.runs[0]!.systemPrompt).toContain(JSON.stringify(hub.getTask(task.id).cwd));
  expect(author.runs[0]!.systemPrompt).toContain("never guess an absolute checkout path");
  await hub.configureReviewer(task.id, { expectedSessionId: activeReviewerSession(hub.getTask(task.id))!.id,
    agent: "claude", reason: "Independent replacement", resume: false });
  await hub.shutdown(100);
  const restarted = create();
  restarted.sendMessage(task.id, "Also keep this follow-up requirement."); await restarted.settled(task.id);
  const runs = next.runs.filter(run => !run.toolsDisabled);
  expect(runs).toHaveLength(2);
  expect(runs[0]!.prompt).toContain("current-finding");
  expect(runs[0]!.prompt).toContain("resolved-old-finding");
  expect(runs[1]!.prompt).not.toContain("Previous findings (historical");
  for (const run of runs) expect(run.prompt).toContain("Also keep this follow-up requirement.");
  await restarted.shutdown(100);
  const again = create(); again.sendMessage(task.id, "Continue checking the whole change."); await again.settled(task.id);
  expect(next.runs.filter(run => !run.toolsDisabled).at(-1)!.prompt).not.toContain("Previous findings (historical");

  const current = activeReviewerSession(again.getTask(task.id))!, events = again.events(task.id);
  expect(reviewerHandoff(events, current)).toBe("");
  expect(reviewerHandoff(events, { ...current, sdkThreadId: "different-thread" })).toContain("Previous findings (historical");
  const last = events.findLast(event => event.type === "invocation_finished" && event.sessionId === current.id)!;
  const failed = events.map(event => event.id === last.id && event.type === "invocation_finished" ? { ...event, status: "failure" as const } : event);
  expect(reviewerHandoff(failed, current)).toContain("Previous findings (historical");
  const first = events.find(event => event.type === "review_result")!;
  if (first.type !== "review_result") throw new Error("Missing review fixture");
  const integration = { ...first, operationId: "integration-fixture", findings: [...first.findings,
    { severity: "high" as const, location: "file.txt:1", message: "Integration finding" }] };
  const handoff = reviewerHandoff([...events, integration], { ...current, sdkThreadId: null });
  expect(handoff).toContain("Integration finding");
  expect(handoff.match(/resolved-old-finding/g)).toHaveLength(1);
});
