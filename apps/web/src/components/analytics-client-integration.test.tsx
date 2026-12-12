// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setLanguage } from "@/i18n";

it("shows localized retry when an absent endpoint returns the SPA and loads a valid response on retry", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setLanguage("zh-TW");
  vi.stubGlobal("EventSource", class { close() {} });
  const response = {
    window: { start: null, end: "2026-01-01T00:00:00Z" }, projects: [], selectedProject: "all",
    tasks: { created: 0, statuses: {}, unrecordedUsageTasks: 0 }, tests: { passed: 0, failed: 0, unknown: 0 }, reviews: { approve: 0, changes: 0 },
    usage: { started: 0, finished: 0, unknown: 0, unavailable: 0, partial: 0, input: null, output: null, intervals: 0, excludedIntervals: 0, intervalInput: null, intervalOutput: null },
    evidence: { items: [], nextCursor: null },
  };
  let calls = 0;
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    if (!String(url).startsWith("/api/analytics?")) return Response.json({ tasks: [], summaries: [] });
    calls++;
    return calls === 1 ? new Response("<!doctype html><html><body>App</body></html>", { status: 200, headers: { "content-type": "text/html" } }) : Response.json(response);
  });
  vi.stubGlobal("fetch", fetcher);
  const { AnalyticsView } = await import("./analytics-view");
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<AnalyticsView onBack={() => {}} onTask={() => {}} />); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("無法載入統計資料");
    expect(container.querySelector("h1")?.textContent).toBe("統計總覽");
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "重試")!.click(); });
    expect(calls).toBe(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("此期間沒有證據");
  } finally {
    await act(() => root.unmount()); container.remove();
  }
});
afterEach(() => { vi.unstubAllGlobals(); setLanguage("en"); });
