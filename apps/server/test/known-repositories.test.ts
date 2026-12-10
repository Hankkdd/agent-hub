import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Task } from "@agent-hub/shared";
import { readRepoSettings } from "../src/core/repo-settings";
import { knownRepositories } from "../src/core/known-repositories";
import { createApp } from "../src/app";
import type { Hub } from "../src/core/hub";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "known-repositories-"));
afterEach(() => fs.rmSync(path.join(dir, "repos.json"), { force: true, recursive: true }));
const tasks = [
  { workflow: "plan", cwd: "/repos/plan", options: { planCheckout: { path: "/worktrees/plan" } } },
  { workflow: "review", cwd: "/worktrees/worker", workspace: { repoPath: "/repos/project" } },
  { workflow: "chat", cwd: "/arbitrary/chat" },
] as unknown as Task[];
it("combines normalized keys and task identities without reading settings values or worktrees", async () => {
  fs.writeFileSync(path.join(dir, "repos.json"), JSON.stringify({ "/repos/a/../project": { secret: "private" }, "/missing/project": {} }));
  const result = knownRepositories(dir, tasks);
  expect(result).toEqual({ repositories: [{ name: "project", path: "/missing/project" }, { name: "plan", path: "/repos/plan" }, { name: "project", path: "/repos/project" }], error: false });
  const app = createApp({ knownRepositories: () => result } as unknown as Hub, "token");
  expect((await app.request("/api/repositories")).status).toBe(401);
  const response = await app.request("/api/repositories", { headers: { authorization: "Bearer token" } });
  expect(await response.json()).toEqual(result);
});
it("retains independent task paths when configuration is missing, invalid or unreadable", () => {
  expect(knownRepositories(dir, tasks).error).toBe(false);
  fs.writeFileSync(path.join(dir, "repos.json"), "{");
  expect(knownRepositories(dir, tasks)).toMatchObject({ error: true, repositories: [{ path: "/repos/plan" }, { path: "/repos/project" }] });
  fs.rmSync(path.join(dir, "repos.json")); fs.mkdirSync(path.join(dir, "repos.json"));
  expect(knownRepositories(dir, tasks).error).toBe(true);
});
it("keeps valid keys if another key is invalid", () => {
  fs.writeFileSync(path.join(dir, "repos.json"), JSON.stringify({ relative: {}, "/valid": {} }));
  expect(knownRepositories(dir, [])).toEqual({ error: true, repositories: [{ name: "valid", path: "/valid" }] });
});

it("does not treat a permission error as a missing settings file", () => {
  const read = vi.spyOn(fs, "readFileSync").mockImplementation(() => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); });
  try {
    expect(knownRepositories(dir, tasks)).toMatchObject({ error: true, repositories: [{ path: "/repos/plan" }, { path: "/repos/project" }] });
    expect(() => readRepoSettings(dir, "/repos/project")).toThrow(/Invalid repos.json: permission denied/);
  } finally { read.mockRestore(); }
});
