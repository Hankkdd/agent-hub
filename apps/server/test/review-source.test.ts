import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reviewSourceTree } from "../src/workspace/review-source";
import { unifiedDiff } from "../src/workspace/git";
import type { Workspace } from "@agent-hub/shared";

let root: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-review-source-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  fs.writeFileSync(path.join(root, "file.txt"), "original\n");
  git("add", "."); git("commit", "-qm", "initial");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("review source identity", () => {
  it("compares full trees across synthetic empty commits", async () => {
    const before = await reviewSourceTree(root);
    const commit = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-qm", "same tree");
    expect(git("rev-parse", "HEAD")).not.toBe(commit);
    expect(before).not.toBeNull();
    expect(await reviewSourceTree(root)).toBe(before);
  });

  it.each(["dirty", "staged", "untracked"])("cannot establish equality with %s changes", async kind => {
    fs.writeFileSync(path.join(root, kind === "untracked" ? "new.txt" : "file.txt"), "changed\n");
    if (kind === "staged") git("add", ".");
    expect(await reviewSourceTree(root)).toBeNull();
  });

  it.each(["--assume-unchanged", "--skip-worktree"])("does not trust status with %s files", async flag => {
    git("update-index", flag, "file.txt");
    fs.writeFileSync(path.join(root, "file.txt"), "hidden edit\n");
    expect(git("status", "--porcelain")).toBe("");
    expect(await reviewSourceTree(root)).toBeNull();
  });

  it("detects changes beyond the supplied diff budget", async () => {
    const baseSha = git("rev-parse", "HEAD");
    const ws = { worktreePath: root, baseSha } as Workspace;
    fs.writeFileSync(path.join(root, "large.txt"), "x".repeat(90_000) + "\n");
    fs.writeFileSync(path.join(root, "z.txt"), "a\n");
    git("add", "."); git("commit", "-qm", "first");
    const diff = await unifiedDiff(ws);
    const tree = await reviewSourceTree(root);
    fs.writeFileSync(path.join(root, "z.txt"), "b\n");
    git("add", "."); git("commit", "-qm", "second");
    expect(await unifiedDiff(ws)).toBe(diff);
    expect(await reviewSourceTree(root)).not.toBe(tree);
  });

  it("detects a binary edit without relying on the textual patch", async () => {
    fs.writeFileSync(path.join(root, "binary.dat"), Buffer.from([0, 1]));
    git("add", "."); git("commit", "-qm", "binary");
    const before = await reviewSourceTree(root);
    fs.writeFileSync(path.join(root, "binary.dat"), Buffer.from([0, 2]));
    git("add", "."); git("commit", "-qm", "changed binary");
    expect(await reviewSourceTree(root)).not.toBe(before);
  });

  it("returns unknown for unavailable or aborted reads", async () => {
    expect(await reviewSourceTree(path.join(root, "missing"))).toBeNull();
    const ac = new AbortController(); ac.abort();
    expect(await reviewSourceTree(root, ac.signal)).toBeNull();
  });
});
