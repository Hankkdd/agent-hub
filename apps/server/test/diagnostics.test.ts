import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Diagnostics, type DiagnosticInput } from "../src/core/diagnostics";
import { readRepoSettings } from "../src/core/repo-settings";

let dir: string, repo: string, diagnostics: Diagnostics;
const command = { description: "Probe", argv: ["probe", "{value}", "prefix-{count}"], params: {
  value: { description: "Value", pattern: ".*" }, count: { description: "Count", pattern: "[0-9]+", default: "3" },
} };
const postgres = { kind: "postgres", description: "Database", container: "myapp-postgres-1", database: "myapp", user: "myapp_readonly", timeoutSeconds: 15 };
function configure(value: unknown) { fs.writeFileSync(path.join(dir, "repos.json"), JSON.stringify({ [repo]: { diagnostics: value } })); }
function stub(name: string, body: string) { fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\n${body}`, { mode: 0o755 }); }
const run = (input: Parameters<Diagnostics["run"]>[0], signal = new AbortController().signal) => diagnostics.run(input, signal);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-diagnostics-"));
  repo = path.join(dir, "repository"); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(dir, "token"), "fixture-hub-token\n");
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  vi.spyOn(console, "info").mockImplementation(() => {});
  diagnostics = new Diagnostics(dir, repo, "task-fixture");
  configure({ probe: command, db: postgres });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("diagnostic settings", () => {
  it("loads both kinds and lists only the public metadata", () => {
    expect(readRepoSettings(dir, repo)?.diagnostics).toEqual({ probe: command, db: postgres });
    expect(diagnostics.list()).toEqual([
      { name: "probe", kind: "command", description: "Probe", params: [ { name: "value", ...command.params.value }, { name: "count", ...command.params.count } ] },
      { name: "db", kind: "postgres", description: "Database" },
    ]);
  });
  it.each<[string, unknown, string]>([
    ["invalid name", { "Bad-name": command }, "Bad-name"],
    ["too many entries", Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`probe-${i}`, command])), "probe-20"],
    ["unknown key", { probe: { ...command, typo: true } }, "probe"],
    ["unknown parameter key", { probe: { ...command, params: { value: { ...command.params.value, typo: true }, count: command.params.count } } }, "probe"],
    ["unknown placeholder", { probe: { ...command, argv: ["probe", "{undeclared}"] } }, "probe"],
    ["unused param", { probe: { ...command, argv: ["probe"] } }, "probe"],
    ["literal braces", { probe: { ...command, argv: ["probe", "{value}", "{count}", "{}"] } }, "probe"],
    ["bad default", { probe: { ...command, params: { value: command.params.value, count: { ...command.params.count, default: "abc" } } } }, "probe"],
    ["bad regex", { probe: { ...command, params: { value: { ...command.params.value, pattern: "[" }, count: command.params.count } } }, "probe"],
    ...[0, 121, 1.5, "30", null].map((timeoutSeconds): [string, unknown, string] => ["bad timeout", { probe: { ...command, timeoutSeconds } }, "probe"]),
    ...["container", "user", "database"].map((key): [string, unknown, string] => ["bad postgres identifier", { db: { ...postgres, [key]: "bad/name" } }, "db"]),
    ["password", { db: { ...postgres, password: "forbidden" } }, "db"],
    ["kind", { probe: { ...command, kind: "other" } }, "probe"],
    ["null kind", { probe: { ...command, kind: null } }, "probe"],
    ["description", { probe: { ...command, description: "two\nlines" } }, "probe"],
    ["argv type", { probe: { ...command, argv: "probe" } }, "probe"],
    ["relative executable", { probe: { ...command, argv: ["./probe"] } }, "probe"],
  ])("rejects %s with repository and diagnostic context", (_label, value, name) => {
    configure(value);
    expect(() => readRepoSettings(dir, repo)).toThrow(`${repo}: diagnostic ${name}:`);
  });
});

it("passes literal arguments, substitutes defaults, uses repository cwd and only the allowed environment", async () => {
  vi.stubEnv("HUB_PRIVATE_VALUE", "must-not-pass");
  stub("probe", 'console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env })); console.error("stderr fixture");');
  const result = await run({ name: "probe", params: { value: "$(id); with spaces | literal" } });
  expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  const report = JSON.parse(result.output.split("\n")[1]!);
  expect(report.argv).toEqual(["$(id); with spaces | literal", "prefix-3"]);
  expect(report.cwd).toBe(repo);
  expect(Object.keys(report.env).sort()).toEqual(["HOME", "LANG", "PATH"].filter(k => process.env[k] !== undefined).sort());
  expect(result.output).toContain("stderr:\nstderr fixture");
  expect(console.info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"taskId":"task-fixture"'));
  expect(JSON.parse(vi.mocked(console.info).mock.calls[0]![0])).toMatchObject({ repository: repo, diagnostic: "probe", params: { count: "3", value: "$(id); with spaces | literal" }, exitCode: 0, durationMs: expect.any(Number) });
});

it.each<Omit<DiagnosticInput, "name">>([
  { params: { value: "x", count: "3x" } }, { params: { value: "a".repeat(201) } }, { params: { value: "a\nb" } },
  { params: { value: "a\rb" } }, { params: { value: "a\0b" } }, { params: {} },
  { params: { value: "x", unknown: "x" } }, { params: { value: "x" }, sql: "SELECT 1" },
])("rejects invalid command input before starting: %j", async (input) => {
  stub("probe", `require("node:fs").writeFileSync(${JSON.stringify(path.join(repo, "ran"))}, "yes");`);
  await expect(run({ name: "probe", ...input })).rejects.toThrow();
  expect(fs.existsSync(path.join(repo, "ran"))).toBe(false);
});

it("builds exactly the postgres command and read-only timeout options", async () => {
  stub("docker", "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 7;");
  const result = await run({ name: "db", sql: "SELECT id FROM posts LIMIT 3" });
  expect(result.exitCode).toBe(7);
  expect(JSON.parse(result.output.split("\n")[1]!)).toEqual(["exec", "-e", "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=15000", "myapp-postgres-1", "psql", "-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-U", "myapp_readonly", "-d", "myapp", "-c", "SELECT id FROM posts LIMIT 3"]);
  expect(JSON.parse(vi.mocked(console.info).mock.calls[0]![0])).toMatchObject({ sql: "SELECT id FROM posts LIMIT 3", exitCode: 7 });
});
it.each([{}, { sql: "" }, { sql: "x".repeat(20001) }, { sql: "\\! id" }, { sql: " \n\t\\! id" }, { sql: "SELECT 1", params: {} }])("rejects invalid postgres input: %j", async input => {
  await expect(run({ name: "db", ...input })).rejects.toThrow();
});

it("redacts both streams before truncating, and drains large output without killing the command", async () => {
  stub("probe", 'console.log("fixture-hub-token https://discord.com/api/webhooks/123/fixture"); console.error("fixture-hub-token"); console.log("x".repeat(2_000_000));');
  const result = await run({ name: "probe", params: { value: "x" } });
  expect(result.exitCode).toBe(0);
  expect(result.output).not.toContain("fixture-hub-token");
  expect(result.output).not.toContain("discord.com");
  expect(result.output).toContain("[redacted]");
  expect(result.output).toHaveLength(32000);
  expect(result.output).toMatch(/\[truncated:.*\]$/);
});
it("redacts stderr as well", async () => {
  stub("probe", 'console.error("fixture-hub-token https://discord.com/api/webhooks/123/fixture");');
  const result = await run({ name: "probe", params: { value: "x" } });
  expect(result.output).toContain("stderr:\n[redacted] [redacted]");
});
it("fails closed before execution if the token cannot be read", async () => {
  stub("probe", 'console.log("should never run");');
  fs.unlinkSync(path.join(dir, "token"));
  await expect(run({ name: "probe", params: { value: "x" } })).rejects.toThrow(/token redaction/);
  expect(console.info).not.toHaveBeenCalled();
});

it.each(["timeout", "abort"])("kills a running diagnostic on %s", async mode => {
  configure({ slow: { description: "Slow", argv: ["probe"], timeoutSeconds: 1 } });
  stub("probe", 'console.log(process.pid); setInterval(() => {}, 1000);');
  const ac = new AbortController();
  const promise = run({ name: "slow" }, ac.signal);
  const timer = mode === "abort" ? setTimeout(() => ac.abort(), 150) : undefined;
  try {
    const result = await promise;
    expect(result.timedOut).toBe(mode === "timeout");
    expect(result.exitCode).toBeNull();
    const pid = Number(result.output.split("\n")[1]);
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { clearTimeout(timer); }
});

it("reads changed settings and invalid settings on each call", async () => {
  stub("probe", 'console.log(process.argv.slice(2).join(" "));');
  expect((await run({ name: "probe", params: { value: "first" } })).output).toContain("prefix-3");
  configure({ probe: { description: "Updated", argv: ["probe", "updated"] } });
  expect(diagnostics.list()[0]!.description).toBe("Updated");
  expect((await run({ name: "probe" })).output).toContain("updated");
  configure({ probe: { ...command, timeoutSeconds: 999 } });
  expect(() => diagnostics.list()).toThrow(/diagnostic probe/);
  await expect(run({ name: "probe" })).rejects.toThrow(/diagnostic probe/);
});
