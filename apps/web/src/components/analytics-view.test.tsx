// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AnalyticsView } from "./analytics-view";
import { setLanguage } from "@/i18n";
import { analyticsUrl, type AnalyticsResponse } from "@/lib/analytics";

vi.mock("@/lib/client", () => ({ client: {} }));

const fixture: AnalyticsResponse = {
  window: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }, projects: [{ id: "a/b &c", name: "Example", pathHint: null }], selectedProject: "all",
  tasks: { created: 1, statuses: { done: 1 }, unrecordedUsageTasks: 1 }, tests: { passed: 1, failed: 0, unknown: 0 }, reviews: { approve: 1, changes: 0 },
  usage: { started: 1, finished: 1, unknown: 0, unavailable: 0, partial: 1, input: null, output: 9, intervals: 1, excludedIntervals: 2, intervalInput: null, intervalOutput: 3 },
  evidence: { items: [{ taskId: "t1", title: "First task", kind: "codex", eventId: "e1", seq: 2, observedAt: "2026-01-02T00:00:00Z", codex: { input: null, output: 4, cachedInput: 2 } }], nextCursor: "next/+" },
};
let container: HTMLDivElement; let root: Root;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); setLanguage("en"); container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(() => root.unmount()); container.remove(); });
const flush = async () => { await act(async () => { await Promise.resolve(); }); };
it("encodes selectors and opaque cursors", () => {
  const url = new URL(analyticsUrl({ period: "7d", project: "a/b &c", cursor: "next/+" }), "http://localhost");
  expect(url.searchParams.get("project")).toBe("a/b &c"); expect(url.searchParams.get("cursor")).toBe("next/+");
});
it("shows partial measurements and unverified observations, paginates and opens a task", async () => {
  const api = { analytics: vi.fn().mockResolvedValueOnce(fixture).mockResolvedValueOnce({ ...fixture, evidence: { items: [{ ...fixture.evidence.items[0], title: "Second task" }], nextCursor: null } }) }; const onTask = vi.fn();
  await act(async () => { root.render(<AnalyticsView api={api} onBack={() => {}} onTask={onTask} />); });
  expect(api.analytics).toHaveBeenCalledWith({ period: "30d", project: "all" });
  expect(container.textContent).toContain("unverified individual counters"); expect(container.textContent).toContain("Not recorded"); expect(container.textContent).toContain("Partial calls: 1");
  await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent?.includes("First task"))!.click(); }); expect(onTask).toHaveBeenCalledWith("t1");
  await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Load more"))!.click(); });
  expect(api.analytics).toHaveBeenLastCalledWith({ period: "30d", project: "all", cursor: "next/+" }); expect(container.textContent).toContain("First task"); expect(container.textContent).toContain("Second task");
});
it("ignores stale filter responses, resets pagination and localizes failures and retry", async () => {
  let resolveOld!: (value: AnalyticsResponse) => void;
  const api = { analytics: vi.fn().mockResolvedValueOnce(fixture).mockImplementationOnce(() => new Promise<AnalyticsResponse>(resolve => { resolveOld = resolve; })).mockResolvedValueOnce({ ...fixture, tasks: { ...fixture.tasks, created: 42 } }).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(fixture) };
  await act(async () => { root.render(<AnalyticsView api={api} onBack={() => {}} onTask={() => {}} />); });
  const select = container.querySelector("select")!;
  await act(async () => { select.value = "7d"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { select.value = "90d"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => resolveOld(fixture)); expect(container.textContent).toContain("Tasks created: 42"); expect(api.analytics).toHaveBeenLastCalledWith({ period: "90d", project: "all" });
  await act(async () => { setLanguage("zh-TW"); }); await flush();
  await act(async () => { select.value = "all"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(container.textContent).toContain("無法載入統計資料");
  await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === "重試")!.click(); }); expect(container.textContent).toContain("未驗證");
});
it("selects a project and Other and provides a phone back control", async () => {
  const api = { analytics: vi.fn().mockResolvedValue(fixture) }; const back = vi.fn();
  await act(async () => { root.render(<AnalyticsView api={api} onBack={back} onTask={() => {}} />); });
  const select = container.querySelectorAll("select")[1]!;
  await act(async () => { select.value = "a/b &c"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(api.analytics).toHaveBeenLastCalledWith({ period: "30d", project: "a/b &c" });
  await act(async () => { select.value = "other"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(api.analytics).toHaveBeenLastCalledWith({ period: "30d", project: "other" });
  const button = container.querySelector(".md\\:hidden button") as HTMLButtonElement;
  await act(async () => button.click()); expect(back).toHaveBeenCalledOnce();
});
it("keeps project choices and the selected label during loading, failure, and retry", async () => {
  let rejectProject!: (error: Error) => void;
  let resolvePeriod!: (value: AnalyticsResponse) => void;
  const options = [{ id: "a/b &c", name: "Example", pathHint: "src/example" }, { id: "second", name: "Second", pathHint: null }];
  const api = { analytics: vi.fn()
    .mockResolvedValueOnce({ ...fixture, projects: options })
    .mockImplementationOnce(() => new Promise<AnalyticsResponse>((_, reject) => { rejectProject = reject; }))
    .mockResolvedValueOnce({ ...fixture, projects: options })
    .mockImplementationOnce(() => new Promise<AnalyticsResponse>(resolve => { resolvePeriod = resolve; }))
    .mockResolvedValueOnce({ ...fixture, projects: options }) };
  await act(async () => { root.render(<AnalyticsView api={api} onBack={() => {}} onTask={() => {}} />); });
  const [period, select] = container.querySelectorAll("select");
  expect(period).toBeDefined(); expect(select).toBeDefined();
  await act(async () => { select!.value = "a/b &c"; select!.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(container.querySelector('[role="status"]')).not.toBeNull();
  expect(select!.value).toBe("a/b &c");
  expect(select!.selectedOptions[0]?.textContent).toBe("Example · src/example");
  expect([...select!.options].map(option => option.value)).toContain("second");
  expect(container.textContent).not.toContain("Tasks created:");
  await act(async () => { rejectProject(new Error("offline")); });
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(select!.value).toBe("a/b &c"); expect(select!.selectedOptions[0]?.textContent).toBe("Example · src/example");
  await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click(); });
  expect(api.analytics).toHaveBeenLastCalledWith({ period: "30d", project: "a/b &c" });
  await act(async () => { period!.value = "7d"; period!.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select!.value).toBe("a/b &c"); expect([...select!.options].map(option => option.value)).toContain("second");
  await act(async () => { select!.value = "second"; select!.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(api.analytics).toHaveBeenLastCalledWith({ period: "7d", project: "second" });
  await act(async () => { resolvePeriod({ ...fixture, projects: [{ id: "stale", name: "Stale", pathHint: null }] }); });
  expect(select!.value).toBe("second"); expect([...select!.options].map(option => option.value)).not.toContain("stale");
});

it("keeps native keyboard focus on the project control while changing filters", async () => {
  const api = { analytics: vi.fn().mockResolvedValue(fixture) };
  await act(async () => { root.render(<AnalyticsView api={api} onBack={() => {}} onTask={() => {}} />); });
  const project = container.querySelectorAll("select")[1]!;
  expect(project.tabIndex).toBe(0);
  project.focus(); expect(document.activeElement).toBe(project);
  await act(async () => {
    project.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    // happy-dom does not implement the browser's native select keyboard default action.
    project.value = "other"; project.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.activeElement).toBe(project);
  expect(api.analytics).toHaveBeenLastCalledWith({ period: "30d", project: "other" });
  const task = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("First task"))!;
  expect(task.tabIndex).toBe(0); task.focus(); expect(document.activeElement).toBe(task);
});

it("localizes known task statuses and displays unknown keys safely", async () => {
  const api = { analytics: vi.fn().mockResolvedValue({ ...fixture, tasks: { ...fixture.tasks, statuses: { done: 2, waiting_user: 3, "<unknown>": 4, constructor: 1 } } }) };
  await act(async () => { setLanguage("zh-TW"); root.render(<AnalyticsView api={api} onBack={() => {}} onTask={() => {}} />); });
  expect(container.textContent).toContain("已完成: 2"); expect(container.textContent).toContain("等你處理: 3");
  expect(container.textContent).toContain("<unknown>: 4"); expect(container.textContent).toContain("constructor: 1");
  expect(container.querySelector("unknown")).toBeNull();
  await act(async () => { setLanguage("en"); });
  expect(container.textContent).toContain("Done: 2"); expect(container.textContent).toContain("Needs you: 3");
});
