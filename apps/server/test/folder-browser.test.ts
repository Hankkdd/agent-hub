import { afterEach, expect, it } from "vitest";
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { browseFolders } from "../src/workspace/folder-browser";

const roots: string[] = [];
async function fixture() { const root = await mkdtemp(path.join(tmpdir(), "folder-browser-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
it("lists hidden immediate directories and excludes escaped links", async () => {
  const home = await fixture(), outside = await fixture();
  await mkdir(path.join(home, ".hidden")); await mkdir(path.join(home, "child"));
  await mkdir(path.join(home, "child", "nested")); await writeFile(path.join(home, "file"), "secret");
  await symlink(outside, path.join(home, "escape")); await symlink(path.join(home, "child"), path.join(home, "link"));
  const result = await browseFolders(undefined, home);
  expect(result.directories).toEqual([".hidden", "child", "link"]);
  expect(result.parent).toBeNull();
  await expect(browseFolders(path.join(home, "escape"), home)).rejects.toThrow();
  await expect(browseFolders(`${home}/child/../child`, home)).rejects.toThrow();
  await expect(browseFolders(outside, home)).rejects.toThrow();
  await expect(browseFolders(path.join(home, "file"), home)).rejects.toThrow();
  await expect(browseFolders(path.join(home, "missing"), home)).rejects.toThrow();
  expect((await browseFolders(path.join(home, "link"), home)).path).toBe(path.join(home, "child"));
});
it("recognizes real Git repositories and worktrees but not nested folders", async () => {
  const home = await fixture(), repo = path.join(home, "repo"), worktree = path.join(home, "worktree");
  await mkdir(repo); execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "other", worktree]);
  await mkdir(path.join(repo, "nested"));
  expect((await browseFolders(repo, home)).isGitRoot).toBe(true);
  expect((await browseFolders(worktree, home)).isGitRoot).toBe(true);
  expect((await browseFolders(path.join(repo, "nested"), home)).isGitRoot).toBe(false);
});
it("makes bounded results explicit", async () => {
  const home = await fixture();
  await Promise.all(Array.from({ length: 205 }, (_, i) => mkdir(path.join(home, `dir${i}`))));
  const result = await browseFolders(home, home);
  expect(result.directories).toHaveLength(200); expect(result.truncated).toBe(true);
});
it("requires the main authentication token for the read-only endpoint", async () => {
  const { createApp } = await import("../src/app");
  const app = createApp({} as import("../src/core/hub").Hub, "main-token", undefined, undefined, undefined, { remoteToken: "remote-token" });
  expect((await app.request("/api/folders")).status).toBe(401);
  expect((await app.request("/api/folders", { headers: { authorization: "Bearer remote-token" } })).status).toBe(403);
  const response = await app.request("/api/folders?path=relative", { headers: { authorization: "Bearer main-token" } });
  expect(response.status).toBe(400); expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "Folder unavailable" });
  expect((await app.request("/api/folders", { method: "POST", headers: { authorization: "Bearer main-token" } })).status).toBe(404);
});

it.skipIf(process.getuid?.() === 0)("rejects a real directory without search or read permission", async () => {
  const home = await fixture(), denied = path.join(home, "denied");
  await mkdir(denied); await chmod(denied, 0);
  try {
    expect((await browseFolders(home, home)).directories).not.toContain("denied");
    await expect(browseFolders(denied, home)).rejects.toMatchObject({ code: "EACCES" });
  } finally { await chmod(denied, 0o700); }
});
