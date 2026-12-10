import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hub } from "../src/core/hub";
import { createApp } from "../src/app";
import { openDb } from "../src/db/index";
import { execFileSync } from "node:child_process";
import { open } from "node:fs/promises";
import { detectTestCommand, repositoryFile, repositoryFileExists } from "../src/workspace/repository-files";
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "detect-tests-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (name: string, text = "") => fs.writeFileSync(path.join(root, name), text);
it.each([
  ["Makefile", "test:\n\techo test", "make test"], ["go.mod", "", "go test ./..."],
  ["package.json", '{"scripts":{"test":"vitest"}}', "npm test"], ["Cargo.toml", "", "cargo test"],
  ["pyproject.toml", "", "pytest"], ["pytest.ini", "", "pytest"],
])("detects %s", async (name, text, expected) => { write(name, text); expect(await detectTestCommand(root)).toBe(expected); });
it("uses ordered toolchain and lockfile precedence and never replaces configuration", async () => {
  write("pytest.ini"); write("Cargo.toml"); write("package.json", '{"scripts":{"test":"vitest"}}'); write("yarn.lock"); write("pnpm-lock.yaml"); write("go.mod"); write("Makefile", "test:\n");
  for (const [file, expected] of [["Makefile", "make test"], ["go.mod", "go test ./..."], ["pnpm-lock.yaml", "pnpm test"], ["yarn.lock", "yarn test"], ["package.json", "npm test"], ["Cargo.toml", "cargo test"], ["pytest.ini", "pytest"]]) {
    expect(await detectTestCommand(root, "custom test")).toBeNull();
    expect(await detectTestCommand(root)).toBe(expected); fs.unlinkSync(path.join(root, file!));
  }
  expect(await detectTestCommand(root)).toBeNull();
});
it("ignores non-targets and invalid package metadata", async () => {
  write("Makefile", " test:\nother-test:\n"); write("package.json", "{"); expect(await detectTestCommand(root)).toBeNull();
  write("package.json", '{"scripts":{"build":"build"}}'); expect(await detectTestCommand(root)).toBeNull();
});
it("does not read symlinks outside the repository, including lockfiles", async () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "outside-tests-"));
  try {
    fs.writeFileSync(path.join(external, "Makefile"), "test:\n"); fs.symlinkSync(path.join(external, "Makefile"), path.join(root, "Makefile"));
    fs.symlinkSync(external, path.join(root, "outside")); expect(await detectTestCommand(root)).toBeNull();
    write("package.json", '{"scripts":{"test":"test"}}'); fs.symlinkSync(path.join(external, "Makefile"), path.join(root, "pnpm-lock.yaml"));
    expect(await detectTestCommand(root)).toBe("npm test");
    write("internal", "test:\n"); fs.unlinkSync(path.join(root, "Makefile")); fs.symlinkSync("internal", path.join(root, "Makefile"));
    expect(await detectTestCommand(root)).toBe("make test");
  } finally { fs.rmSync(external, { force: true, recursive: true }); }
});

it("returns detection through the settings API without persisting it or changing workflow settings", async () => {
  execFileSync("git", ["init", "-q", root]); write("go.mod");
  const data = path.join(root, "data"); fs.mkdirSync(data);
  const db = openDb(":memory:"); const hub = new Hub({ db, dataDir: data, agents: {}, maxConcurrent: 1 });
  try {
    const app = createApp(hub, "token");
    const get = () => app.request(`/api/repo-settings?path=${encodeURIComponent(data)}`, { headers: { authorization: "Bearer token" } });
    expect(await (await get()).json()).toEqual({ detectedTestCommand: "go test ./..." });
    expect(await hub.repoSettings(root)).toBeNull(); expect(fs.existsSync(path.join(data, "repos.json"))).toBe(false);
    const contents = JSON.stringify({ [root]: { testCommand: "custom test" } }); fs.writeFileSync(path.join(data, "repos.json"), contents);
    expect(await (await get()).json()).toEqual({ testCommand: "custom test", detectedTestCommand: null });
    expect(fs.readFileSync(path.join(data, "repos.json"), "utf8")).toBe(contents);
  } finally { await hub.shutdown(); }
});

it("checks marker existence without reading and keeps symlinks contained", async () => {
  const markers = ["go.mod", "pnpm-lock.yaml", "yarn.lock", "Cargo.toml", "pyproject.toml", "pytest.ini"];
  for (const name of markers) write(name, "marker contents");
  const handle = await open(path.join(root, "go.mod"));
  const read = vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, "read");
  try {
    for (const name of markers) expect(await repositoryFileExists(root, name)).toBe(true);
    expect(await detectTestCommand(root)).toBe("go test ./...");
    expect(read).not.toHaveBeenCalled();
    fs.symlinkSync("go.mod", path.join(root, "internal-link"));
    expect(await repositoryFileExists(root, "internal-link")).toBe(true);
    fs.symlinkSync(path.dirname(root), path.join(root, "external-link"));
    expect(await repositoryFileExists(root, "external-link")).toBe(false);
    fs.mkdirSync(path.join(root, "directory"));
    expect(await repositoryFileExists(root, "directory")).toBe(false);
    expect(await repositoryFileExists(root, "missing")).toBe(false);
    expect(read).not.toHaveBeenCalled();
  } finally { read.mockRestore(); await handle.close(); }
});

it("allocates only the available file size capped by the read limit", async () => {
  write("small", "abc"); write("large", "x".repeat(100));
  const alloc = vi.spyOn(Buffer, "alloc");
  try {
    expect(await repositoryFile(root, "small")).toBe("abc");
    expect(alloc).toHaveBeenCalledWith(3);
    alloc.mockClear();
    expect(await repositoryFile(root, "large", 32)).toBe("x".repeat(32));
    expect(alloc).toHaveBeenCalledWith(32);
    expect(alloc).not.toHaveBeenCalledWith(1_000_000);
  } finally { alloc.mockRestore(); }
});

it("bounds Makefile and package metadata reads to 256 KiB", async () => {
  write("Makefile", "#".repeat(256 * 1024) + "\ntest:\n");
  write("package.json", " ".repeat(256 * 1024) + '{"scripts":{"test":"test"}}');
  expect(await detectTestCommand(root)).toBeNull();
});
