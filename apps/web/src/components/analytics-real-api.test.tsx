// @vitest-environment happy-dom
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setLanguage } from "@/i18n";

let fixture: ChildProcess | undefined;
afterEach(async () => {
  if (fixture && fixture.exitCode === null) { const exited = once(fixture, "exit"); fixture.kill("SIGTERM"); await exited; }
  fixture = undefined; vi.unstubAllGlobals(); setLanguage("en");
});

it("renders real authenticated API results, filters and paginates evidence, and recovers from API errors", async () => {
  fixture = spawn(process.execPath, ["--import", "tsx", "../web/test/fixtures/analytics-server.ts"], { cwd: path.resolve(process.cwd(), "../server"), stdio: ["ignore", "pipe", "pipe"] });
  const setup = await new Promise<{ port: number; project: string }>((resolve, reject) => {
    let output = "", errors = "";
    fixture!.stderr!.on("data", chunk => { errors += String(chunk); });
    fixture!.once("exit", () => reject(new Error(`Fixture exited: ${errors}`)));
    fixture!.stdout!.on("data", chunk => { output += String(chunk); if (output.includes("\n")) resolve(JSON.parse(output.split("\n")[0]!)); });
  });
  const origin = `http://127.0.0.1:${setup.port}`;
  let setCookie: string | undefined;
  const realFetch = (url: string | URL, init?: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
    const headers = new Headers(init?.headers);
    const req = request(url, { method: init?.method ?? "GET", headers: Object.fromEntries(headers) }, res => {
      setCookie = res.headers["set-cookie"]?.[0];
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.from(chunk)));
      res.on("end", () => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : value);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: responseHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });
  expect((await realFetch(`${origin}/api/analytics`)).status).toBe(401);
  const login = await realFetch(`${origin}/api/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "fictional-analytics-fixture" }) });
  expect(login.status).toBe(200);
  const cookie = setCookie!.split(";")[0]!;
  const requests: string[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    requests.push(url);
    return realFetch(new URL(url, origin), { ...init, headers: { ...init?.headers, cookie } });
  });
  vi.stubGlobal("EventSource", class { close() {} });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); setLanguage("en");
  const { AnalyticsView } = await import("./analytics-view");
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); const onTask = vi.fn();
  const waitFor = async (condition: () => boolean) => {
    for (let i = 0; i < 100; i++) { if (condition()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); }
    throw new Error(`Timed out waiting for analytics UI: ${container.textContent}`);
  };
  const change = async (select: HTMLSelectElement, value: string) => { await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); }); };
  try {
    await act(async () => { root.render(<AnalyticsView onBack={() => {}} onTask={onTask} />); });
    await waitFor(() => container.textContent?.includes("Tasks created: 2") === true);
    expect(container.textContent).toContain("Passed: 27 · Failed: 28");
    expect(container.textContent).toContain("Calls with unknown usage: 1");
    expect(container.textContent).toContain("Partial calls: 1");
    expect(container.textContent).toContain("Known subtotal (tokens; input includes cached input): Input Not recorded · Output Not recorded");
    const selects = container.querySelectorAll("select"), period = selects[0]!, project = selects[1]!;
    expect([...project.options].map(option => option.value)).toContain(setup.project);
    await change(project, setup.project);
    await waitFor(() => container.textContent?.includes("Tasks created: 1") === true);
    expect(requests.some(url => url.includes(encodeURIComponent(setup.project).replace(/%20/g, "+")))).toBe(true);
    await change(period, "7d");
    await waitFor(() => !container.querySelector('[role="status"]'));
    expect(container.textContent).toContain("Tasks created: 1");
    const more = [...container.querySelectorAll("button")].find(button => button.textContent === "Load more evidence");
    expect(more).toBeDefined(); await act(async () => { more!.click(); });
    await waitFor(() => container.textContent?.includes("unverified individual counters") === true);
    expect(container.textContent).toContain("Input 100 · Output Not recorded · Cached input 20");
    expect(container.querySelectorAll("li")).toHaveLength(58);
    const taskButton = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Named task"))!;
    await act(async () => { taskButton.click(); }); expect(onTask).toHaveBeenCalledWith("named");
    await change(project, "other"); await waitFor(() => container.textContent?.includes("Tasks created: 0") === true);
    await change(period, "30d"); await waitFor(() => container.textContent?.includes("Tasks created: 1") === true);
    expect(container.textContent).toContain("Needs you: 1");
    const invalid = document.createElement("option"); invalid.value = "invalid-project"; invalid.textContent = "Invalid"; project.append(invalid);
    await change(project, "invalid-project"); await waitFor(() => !!container.querySelector('[role="alert"]'));
    expect(container.textContent).toContain("Unable to load analytics.");
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click(); });
    await waitFor(() => !!container.querySelector('[role="alert"]'));
    await change(project, "all"); await waitFor(() => container.textContent?.includes("Tasks created: 2") === true);
  } finally { await act(() => root.unmount()); container.remove(); }
}, 30000);
