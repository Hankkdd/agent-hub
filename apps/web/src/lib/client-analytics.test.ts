import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AnalyticsResponse } from "./analytics";

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("location", { href: "http://example.invalid/" });
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ tasks: [], summaries: [] })));
});
afterEach(() => vi.unstubAllGlobals());

it("requests the analytics contract using the actual client and URL-safe selectors", async () => {
  const { client } = await import("./client");
  const fetcher = vi.mocked(fetch);
  const response: AnalyticsResponse = {
    window: { start: null, end: "2026-01-01T00:00:00Z" }, projects: [], selectedProject: "a/b &c",
    tasks: { created: 0, statuses: {}, unrecordedUsageTasks: 0 }, tests: { passed: 0, failed: 0, unknown: 0 }, reviews: { approve: 0, changes: 0 },
    usage: { started: 0, finished: 0, unknown: 0, unavailable: 0, partial: 0, input: null, output: null, intervals: 0, excludedIntervals: 0, intervalInput: null, intervalOutput: null },
    evidence: { items: [], nextCursor: null },
  };
  fetcher.mockClear(); fetcher.mockResolvedValueOnce(Response.json(response));
  await expect(client.analytics({ period: "7d", project: "a/b &c", cursor: "next/+?=" })).resolves.toEqual(response);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(init?.method ?? "GET").toBe("GET");
  const parsed = new URL(String(url), "http://example.invalid");
  expect(parsed.pathname).toBe("/api/analytics");
  expect([...parsed.searchParams]).toEqual([["period", "7d"], ["project", "a/b &c"], ["cursor", "next/+?="]]);
  fetcher.mockResolvedValueOnce(Response.json(response));
  await client.analytics({ period: "30d", project: "all" });
  expect(fetcher.mock.calls[1]![0]).toBe("/api/analytics?period=30d&project=all");
});

it("propagates HTTP failure and handles an unauthorized response", async () => {
  const { client } = await import("./client");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 503 }));
  await expect(client.analytics({ period: "all", project: "other" })).rejects.toThrow("Unavailable");
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(client.analytics({ period: "30d", project: "all" })).rejects.toThrow();
  expect(client.connection()).toBe("unauthorized");
});

it("rejects the successful HTML SPA fallback and invalid JSON contract", async () => {
  const { client } = await import("./client");
  const query = { period: "30d" as const, project: "all" };
  vi.mocked(fetch).mockResolvedValueOnce(new Response("<!doctype html><html><body>App</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
  await expect(client.analytics(query)).rejects.toThrow("Invalid analytics response");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ projects: [], evidence: {} }));
  await expect(client.analytics(query)).rejects.toThrow("Invalid analytics response");
});
