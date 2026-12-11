import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Diagnostics } from "../src/core/diagnostics";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({ default: { readFile: vi.fn(async () => "fixture-token") } }));
vi.mock("../src/core/repo-settings", () => ({ readRepoSettings: () => ({ diagnostics: {
  probe: { description: "Probe", argv: ["probe"], timeoutSeconds: 1 },
} }) }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture() {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, stdout: new PassThrough(), stderr: new PassThrough() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const ac = new AbortController();
  const removeListener = vi.spyOn(ac.signal, "removeEventListener");
  const pending = new Diagnostics("/fixture/data", "/fixture/repository", "fixture-task").run({ name: "probe" }, ac.signal);
  return { child, ac, removeListener, pending };
}

it.each(["timeout", "abort"])("resolves once and destroys pipes after the %s backstop even without close", async mode => {
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("Group already gone"), { code: "ESRCH" });
  });
  const { child, ac, removeListener, pending } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  expect(spawn).toHaveBeenLastCalledWith("probe", [], expect.objectContaining({ detached: true }));
  child.stdout.write("collected output"); child.stderr.write("collected error");
  let resolved = false;
  void pending.then(() => { resolved = true; });
  if (mode === "timeout") await vi.advanceTimersByTimeAsync(1000);
  else ac.abort();
  expect(kill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
  await vi.advanceTimersByTimeAsync(1999);
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual({ exitCode: null, timedOut: mode === "timeout", output: "stdout:\ncollected output\nstderr:\ncollected error",
    collectedAt: expect.any(String), durationMs: mode === "timeout" ? 3000 : 2000, truncated: false });
  expect(child.stdout.destroyed).toBe(true); expect(child.stderr.destroyed).toBe(true);
  expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(child.listenerCount("close")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  child.emit("close", 0); ac.abort();
  await vi.advanceTimersByTimeAsync(30000);
  expect(console.info).toHaveBeenCalledTimes(1);
  expect(kill).toHaveBeenCalledTimes(1);
});

it("cleans up the timeout and abort listener when a spawn error closes the process", async () => {
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const { child, ac, removeListener, pending } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  child.emit("error", new Error("spawn failed")); child.emit("close", -2);
  expect(await pending).toMatchObject({ exitCode: -2, timedOut: false, output: expect.stringContaining("spawn failed") });
  expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
  ac.abort(); await vi.advanceTimersByTimeAsync(30000);
  expect(kill).not.toHaveBeenCalled();
  child.stdout.destroy(); child.stderr.destroy();
});
