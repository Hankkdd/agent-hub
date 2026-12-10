import type { DeployStatus } from "@agent-hub/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { autoDeployOnce, ciState, githubRepo, type AutoDeployDeps, type AutoDeployState, type CheckRun } from "../src/deploy/auto-deploy";

const current = "a".repeat(40), target = "b".repeat(40);
let status: DeployStatus, runs: CheckRun[], postStatus: number, state: AutoDeployState;
let calls: string[], logs: string[], githubFails: boolean;

const passing: CheckRun[] = [
  { name: "check", status: "completed", conclusion: "success" },
  { name: "images", status: "completed", conclusion: "skipped" },
];

beforeEach(() => {
  status = {
    enabled: true, current: { sha: current, subject: "Current" }, target: { sha: target, subject: "Target" },
    pending: [{ sha: target, subject: "Target" }], dirty: false, deploying: false, history: null, last: null,
  };
  runs = passing;
  postStatus = 200;
  state = { reported: "" };
  calls = [];
  logs = [];
  githubFails = false;
});

const deps = (): AutoDeployDeps => ({
  async hub(method, body) {
    calls.push(`hub ${method}${body ? ` ${JSON.stringify(body)}` : ""}`);
    if (method === "GET") return { status: 200, body: status };
    return { status: postStatus, body: postStatus === 409 ? { error: "Finish running and waiting tasks before deploying" } : { ...status, last: { sha: target, requestedAt: "2026-01-01T00:00:00Z", outcome: "running" } } };
  },
  async github(method, path, body) {
    calls.push(`github ${method} ${path}${body ? ` ${JSON.stringify(body)}` : ""}`);
    if (githubFails) throw new Error("gh: not logged in");
    if (path.startsWith("commits/")) return { check_runs: runs };
    if (path === "deployments") return { id: 7 };
    return {};
  },
  async readState() { return state; },
  async writeState(next) { state = next; },
  log: (line) => logs.push(line),
  requiredChecks: ["check"],
});

it("deploys origin/main once its CI passed", async () => {
  expect(await autoDeployOnce(deps())).toBe("started");
  expect(calls).toEqual([
    "hub GET", `github GET commits/${target}/check-runs?per_page=100`, `hub POST {"sha":"${target}"}`,
  ]);
});

it.each([
  ["nothing is pending", () => { status.pending = []; }, "up_to_date"],
  ["deploy is disabled", () => { status.enabled = false; status.disabledReason = "unit_not_installed"; }, "disabled"],
  ["a deploy is in progress", () => { status.deploying = true; }, "busy"],
  ["the last deploy is still running", () => { status.last = { sha: target, requestedAt: "2026-01-01T00:00:00Z", outcome: "running" }; }, "busy"],
  ["the checkout is dirty", () => { status.dirty = true; }, "dirty"],
] as const)("does not touch GitHub or deploy when %s", async (_, arrange, result) => {
  arrange();
  expect(await autoDeployOnce(deps())).toBe(result);
  expect(calls).toEqual(["hub GET"]);
});

it.each([
  ["still running", [{ name: "check", status: "in_progress", conclusion: null }], "ci_pending"],
  ["not reported yet", [], "ci_pending"],
  ["failing", [{ name: "check", status: "completed", conclusion: "failure" }], "ci_failed"],
  ["failing in another job", [...passing, { name: "images", status: "completed", conclusion: "cancelled" }], "ci_failed"],
] as const)("waits when CI is %s", async (_, checkRuns, result) => {
  runs = [...checkRuns];
  expect(await autoDeployOnce(deps())).toBe(result);
  expect(calls.some((call) => call.startsWith("hub POST"))).toBe(false);
});

it("does not retry a commit whose deploy already failed", async () => {
  status.last = { sha: target, requestedAt: "2026-01-01T00:00:00Z", outcome: "failed", result: "exit-code" };
  state.reported = `${target} 2026-01-01T00:00:00Z`;
  expect(await autoDeployOnce(deps())).toBe("failed_before");
  expect(calls).toEqual(["hub GET"]);
});

it("treats a refusal from the Hub, such as running tasks, as try again later", async () => {
  postStatus = 409;
  expect(await autoDeployOnce(deps())).toBe("refused");
  expect(logs.at(-1)).toContain("Finish running and waiting tasks");
});

it("fails loudly on an unexpected Hub response", async () => {
  postStatus = 500;
  await expect(autoDeployOnce(deps())).rejects.toThrow("HTTP 500");
});

it("reports each finished deploy to GitHub once, including sidebar deploys", async () => {
  status.pending = [];
  status.last = { sha: current, requestedAt: "2026-01-01T00:00:00Z", outcome: "succeeded" };
  await autoDeployOnce(deps());
  expect(calls).toEqual([
    "hub GET",
    `github POST deployments {"ref":"${current}","environment":"production","production_environment":true,"auto_merge":false,"required_contexts":[],"description":"Agent Hub deploy"}`,
    `github POST deployments/7/statuses {"state":"success","description":"Deployed"}`,
  ]);
  expect(state.reported).toBe(`${current} 2026-01-01T00:00:00Z`);
  calls = [];
  await autoDeployOnce(deps());
  expect(calls).toEqual(["hub GET"]);
});

it("reports a failed deploy as a failure and retries reporting after a GitHub error", async () => {
  status.pending = [];
  status.last = { sha: current, requestedAt: "2026-01-01T00:00:00Z", outcome: "failed", result: "exit-code" };
  githubFails = true;
  await autoDeployOnce(deps());
  expect(state.reported).toBe("");
  expect(logs.at(-1)).toContain("Could not report");
  githubFails = false;
  calls = [];
  await autoDeployOnce(deps());
  expect(calls.at(-1)).toBe(`github POST deployments/7/statuses {"state":"failure","description":"Failed (exit-code)"}`);
});

it("records the deploy it finds on its first pass as a baseline without reporting it", async () => {
  state = {};
  status.pending = [];
  status.last = { sha: current, requestedAt: "2026-01-01T00:00:00Z", outcome: "succeeded" };
  await autoDeployOnce(deps());
  expect(calls).toEqual(["hub GET"]);
  expect(state.reported).toBe(`${current} 2026-01-01T00:00:00Z`);
});

it("requires every named check to exist and pass", () => {
  expect(ciState(passing, ["check"])).toBe("success");
  expect(ciState(passing, ["check", "build"])).toBe("pending");
  expect(ciState([{ name: "check", status: "completed", conclusion: "neutral" }], ["check"])).toBe("success");
});

it("reads the repository from SSH and HTTPS remotes", () => {
  expect(githubRepo("git@github.com:owner/repo.git\n")).toBe("owner/repo");
  expect(githubRepo("https://github.com/owner/repo")).toBe("owner/repo");
  expect(() => githubRepo("git@example.invalid:owner/repo.git")).toThrow("not a GitHub repository");
});

const webhook = "https://discord.com/api/webhooks/<webhook-id>/<webhook-token>";
function discordDeps() {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const options = { ...deps(), discord: { repo: "owner/repo", webhook, mention: "1", fetch: send } };
  state.notifications = { sent: {}, pending: {} };
  const payload = (index = 0) => JSON.parse(send.mock.calls[index]![1]!.body as string);
  return { options, send, payload };
}

it("notifies a timer start quietly with at most five subjects, once across passes", async () => {
  const { options, send, payload } = discordDeps();
  status.pending = Array.from({ length: 7 }, (_, i) => ({ sha: target, subject: `Subject ${i}` }));
  await autoDeployOnce(options);
  expect(payload()).toEqual({
    content: `自動部署開始\n版本：bbbbbbbb Target\n提交數：7\n${Array.from({ length: 5 }, (_, i) => `提交：Subject ${i}`).join("\n")}\n提交：https://github.com/owner/repo/commit/${target}`,
    flags: 4096, allowed_mentions: { parse: [] },
  });
  expect(send.mock.calls[0]![1]).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
  state = JSON.parse(JSON.stringify(state));
  await autoDeployOnce({ ...options });
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["succeeded", "failed"] as const)("notifies a %s button deploy once independently of GitHub reporting", async (outcome) => {
  const { options, send, payload } = discordDeps();
  status.pending = [];
  status.last = { sha: current, requestedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:30Z", outcome,
    result: "exit-code", exitStatus: "1", log: "SECRET RAW LOG" };
  state.reported = `${current} ${status.last.requestedAt}`;
  await autoDeployOnce(options);
  expect(payload().content).toContain("aaaaaaaa");
  expect(payload().content).not.toContain("SECRET RAW LOG");
  if (outcome === "succeeded") {
    expect(payload().content).toContain("Current");
    expect(payload().content).toContain("耗時：90 秒");
    expect(payload().flags).toBe(4096);
    expect(payload().allowed_mentions).toEqual({ parse: [] });
  } else {
    expect(payload().content).toContain("exit-code / 1");
    expect(payload().content).toContain("已回復先前版本");
    expect(payload().content).toContain(`journalctl --user -u agent-hub-deploy@${current}.service`);
    expect(payload().content).toMatch(/^<@1> /);
    expect(payload().flags).toBeUndefined();
    expect(payload().allowed_mentions).toEqual({ parse: [], users: ["1"] });
  }
  state = JSON.parse(JSON.stringify(state));
  await autoDeployOnce(options);
  expect(send).toHaveBeenCalledTimes(1);
  status.last.requestedAt = "2026-01-02T00:00:00Z";
  await autoDeployOnce(options);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["dirty", "ci_failed"])("notifies %s loudly once per target SHA", async (kind) => {
  const { options, send, payload } = discordDeps();
  if (kind === "dirty") status.dirty = true;
  else runs = [{ name: "failing job @everyone <@2>", status: "completed", conclusion: "failure" }];
  expect(await autoDeployOnce(options)).toBe(kind);
  expect(payload().content).toContain(kind === "dirty" ? "本機變更" : "failing job @everyone <@2>");
  expect(payload().content).toMatch(/^<@1> /);
  expect(payload().allowed_mentions).toEqual({ parse: [], users: ["1"] });
  expect(payload().flags).toBeUndefined();
  state = JSON.parse(JSON.stringify(state));
  await autoDeployOnce(options);
  expect(send).toHaveBeenCalledTimes(1);
  status.target!.sha = "c".repeat(40);
  await autoDeployOnce(options);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["busy", "up_to_date", "ci_pending", "refused", "failed_before"])("keeps %s silent", async (kind) => {
  const { options, send } = discordDeps();
  if (kind === "busy") status.deploying = true;
  if (kind === "up_to_date") status.pending = [];
  if (kind === "ci_pending") runs = [];
  if (kind === "refused") postStatus = 409;
  if (kind === "failed_before") {
    status.last = { sha: target, requestedAt: "2026-01-01T00:00:00Z", outcome: "failed" };
    const key = `${target} ${status.last.requestedAt}`;
    state.reported = key;
    state.notifications!.sent.failed = key;
  }
  expect(await autoDeployOnce(options)).toBe(kind);
  expect(send).not.toHaveBeenCalled();
});

it.each(["started", "succeeded", "failed", "ci_failed", "dirty", "busy"])("baselines %s on the first pass without replaying history", async (kind) => {
  const { options, send } = discordDeps();
  state = {};
  if (kind === "dirty") status.dirty = true;
  if (kind === "ci_failed") runs = [{ name: "check", status: "completed", conclusion: "failure" }];
  if (kind === "busy") status.last = { sha: target, requestedAt: "2026-01-01T00:00:00Z", outcome: "running" };
  if (kind === "succeeded" || kind === "failed") {
    status.pending = [];
    status.last = { sha: current, requestedAt: "2026-01-01T00:00:00Z", outcome: kind };
  }
  await autoDeployOnce(options);
  expect(state.notifications).toBeDefined();
  state = JSON.parse(JSON.stringify(state));
  await autoDeployOnce(options);
  expect(send).not.toHaveBeenCalled();
});

it.each([undefined, "", "https://example.invalid/api/webhooks/secret"])("leaves notification state untouched without a valid webhook (%s)", async (value) => {
  const { options, send } = discordDeps();
  state = { reported: "" };
  options.discord.webhook = value!;
  expect(await autoDeployOnce(options)).toBe("started");
  expect(state).toEqual({ reported: "" });
  expect(send).not.toHaveBeenCalled();
});

it.each(["http", "network", "timeout"])("retries a %s error after restart without affecting deployment", async (failure) => {
  const { options, send } = discordDeps();
  const timeout = vi.spyOn(AbortSignal, "timeout");
  if (failure === "http") send.mockResolvedValueOnce(new Response(webhook, { status: 429 }));
  else send.mockRejectedValueOnce(failure === "timeout" ? new DOMException(webhook, "TimeoutError") : new Error(webhook));
  expect(await autoDeployOnce(options)).toBe("started");
  expect(logs.at(-1)).toBe(failure === "http" ? "Discord notification failed: HTTP 429" : "Discord notification failed: no HTTP status");
  expect(logs.join(" ")).not.toContain(webhook);
  expect(state.notifications!.sent.started).toBeUndefined();
  expect(state.notifications!.pending.started).toBeDefined();
  expect(timeout).toHaveBeenCalledWith(10_000);
  state = JSON.parse(JSON.stringify(state));
  status.deploying = true;
  expect(await autoDeployOnce(options)).toBe("busy");
  expect(send).toHaveBeenCalledTimes(2);
  expect(state.notifications!.sent.started).toBe(`${target} 2026-01-01T00:00:00Z`);
  expect(state.notifications!.pending).toEqual({});
  timeout.mockRestore();
});

it("starts the deploy before waiting for Discord delivery", async () => {
  const { options, send } = discordDeps();
  let resolve!: (response: Response) => void;
  send.mockImplementation(() => new Promise(r => { resolve = r; }));
  const pass = autoDeployOnce(options);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(calls).toContain(`hub POST {"sha":"${target}"}`);
  resolve(new Response(null, { status: 204 }));
  expect(await pass).toBe("started");
});

it("baselines Discord separately when GitHub reporting already has state", async () => {
  const { options, send } = discordDeps();
  state = { reported: "previous deploy" };
  status.dirty = true;
  await autoDeployOnce(options);
  await autoDeployOnce(options);
  expect(send).not.toHaveBeenCalled();
  expect(state.reported).toBe("previous deploy");
  expect(state.notifications!.sent.dirty).toBe(target);
});

it("retries a completion notification even after GitHub accepted its report", async () => {
  const { options, send } = discordDeps();
  status.pending = [];
  status.last = { sha: current, requestedAt: "2026-01-01T00:00:00Z", outcome: "succeeded" };
  send.mockRejectedValueOnce(new Error("offline"));
  await autoDeployOnce(options);
  expect(state.reported).toBe(`${current} ${status.last.requestedAt}`);
  expect(state.notifications!.sent.succeeded).toBeUndefined();
  state = JSON.parse(JSON.stringify(state));
  await autoDeployOnce(options);
  expect(send).toHaveBeenCalledTimes(2);
  expect(state.notifications!.sent.succeeded).toBe(state.reported);
});

it("looks up a superseded successful commit's subject and retries lookup failures", async () => {
  const { options, send, payload } = discordDeps();
  status.pending = [];
  status.last = { sha: "c".repeat(40), requestedAt: "2026-01-01T00:00:00Z", outcome: "succeeded" };
  state.reported = `${status.last.sha} ${status.last.requestedAt}`;
  const github = vi.fn<AutoDeployDeps["github"]>().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ commit: { message: "Superseded subject\n\nCommit body" } });
  options.github = github;
  await autoDeployOnce(options);
  expect(send).not.toHaveBeenCalled();
  expect(state.notifications!.sent.succeeded).toBeUndefined();
  await autoDeployOnce(options);
  expect(github).toHaveBeenCalledWith("GET", `commits/${status.last.sha}`);
  expect(payload().content).toContain("cccccccc Superseded subject");
  expect(payload().content).not.toContain("Commit body");
});

it("bounds content, preserves the commit link and rejects invalid mention configuration", async () => {
  const { options, payload } = discordDeps();
  options.discord.mention = "@everyone";
  status.target!.subject = "Long subject ".repeat(300);
  runs = [{ name: "Failure ".repeat(500), status: "completed", conclusion: "failure" }];
  await autoDeployOnce(options);
  expect(payload().content.length).toBeLessThan(2000);
  expect(payload().content.endsWith(`提交：https://github.com/owner/repo/commit/${target}`)).toBe(true);
  expect(payload().content).not.toContain("@everyone");
  expect(payload().allowed_mentions).toEqual({ parse: [] });
});

it("does not fail a deploy when Discord state cannot be persisted", async () => {
  const { options, send } = discordDeps();
  options.writeState = async () => { throw new Error("unwritable state"); };
  expect(await autoDeployOnce(options)).toBe("started");
  expect(send).not.toHaveBeenCalled();
  expect(logs.at(-1)).toBe("Could not persist Discord deploy notification state");
});
