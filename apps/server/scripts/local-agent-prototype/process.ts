import { spawn } from "node:child_process";
import { LocalPrototypeError } from "./config";
export interface ProcessOptions { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; input?: string }
export interface ProcessResult { stdout: string; stderr: string; exitCode: number | null; failure: "timeout" | "cancelled" | "output_limit" | "spawn" | null }
export type Command = (command: string, args: string[], options?: ProcessOptions) => Promise<ProcessResult>;
export const run: Command = (command, args, options = {}) => new Promise(resolve => {
  if (options.signal?.aborted) { resolve({ stdout: "", stderr: "", exitCode: null, failure: "cancelled" }); return; }
  const child = spawn(command, args, { detached: true, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" } });
  let stdout = "", stderr = "", bytes = 0;
  let failure: ProcessResult["failure"] = null;
  const kill = () => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } } };
  const stop = (reason: ProcessResult["failure"]) => { failure ??= reason; kill(); };
  const cancel = () => stop("cancelled");
  const timer = setTimeout(() => stop("timeout"), options.timeoutMs ?? 30000);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  const collect = (chunk: string, channel: "stdout" | "stderr") => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > (options.maxBytes ?? 2 * 1024 * 1024)) { stop("output_limit"); return; }
    if (channel === "stdout") stdout += chunk; else stderr += chunk;
  };
  child.stdout.on("data", (chunk: string) => collect(chunk, "stdout"));
  child.stderr.on("data", (chunk: string) => collect(chunk, "stderr"));
  child.stdin.on("error", () => {});
  child.on("error", () => { failure ??= "spawn"; });
  child.on("close", exitCode => {
    clearTimeout(timer); options.signal?.removeEventListener("abort", cancel);
    // Kill descendants retaining no stdio even after their parent exits.
    kill();
    resolve({ stdout, stderr, exitCode, failure });
  });
  child.stdin.end(options.input ?? "");
});
export async function checked(command: Command, bin: string, args: string[], options?: ProcessOptions): Promise<ProcessResult> {
  const result = await command(bin, args, options);
  if (result.failure || result.exitCode !== 0) throw new LocalPrototypeError(result.failure?.toUpperCase() ?? "PROCESS_FAILED");
  return result;
}

export async function container<T>(command: Command, name: string, args: string[], action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    await checked(command, "docker", ["run", "-d", "--name", name, ...args], { signal });
    return await action();
  } finally {
    // An aborted request cannot abort cleanup; partial docker-run success also needs removal.
    await checked(command, "docker", ["rm", "--force", name], { timeoutMs: 10000 });
  }
}
