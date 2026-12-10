import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { inside, openDirectory } from "./folder-browser";

/** Resolve links inside the repository, then anchor reads without following another link. */
async function withRepositoryFile<T>(repository: string, name: string, use: (file: FileHandle, size: number) => Promise<T>): Promise<T | null> {
  try {
    const root = await realpath(repository);
    const target = await realpath(path.join(root, name));
    if (!inside(root, target)) return null;
    const dir = await openDirectory(root, path.dirname(target));
    try {
      const file = await open(`/proc/self/fd/${dir.fd}/${path.basename(target)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) return null;
        return await use(file, stat.size);
      } finally { await file.close(); }
    } finally { await dir.close(); }
  } catch { return null; }
}

export async function repositoryFile(repository: string, name: string, limit = 1_000_000): Promise<string | null> {
  return withRepositoryFile(repository, name, async (file, size) => {
    const buffer = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  });
}

export async function repositoryFileExists(repository: string, name: string): Promise<boolean> {
  return await withRepositoryFile(repository, name, async () => true) === true;
}

export async function detectTestCommand(repository: string, configured?: string): Promise<string | null> {
  if (configured) return null;
  const read = (name: string) => repositoryFile(repository, name, 256 * 1024);
  const exists = (name: string) => repositoryFileExists(repository, name);
  if (/^test:/m.test(await read("Makefile") ?? "")) return "make test";
  if (await exists("go.mod")) return "go test ./...";
  try {
    const pkg: unknown = JSON.parse(await read("package.json") ?? "null");
    if (pkg && typeof pkg === "object" && "scripts" in pkg && pkg.scripts && typeof pkg.scripts === "object" && "test" in pkg.scripts && typeof pkg.scripts.test === "string") {
      return await exists("pnpm-lock.yaml") ? "pnpm test" : await exists("yarn.lock") ? "yarn test" : "npm test";
    }
  } catch { /* Invalid package metadata does not prevent checking other toolchains. */ }
  if (await exists("Cargo.toml")) return "cargo test";
  if (await exists("pyproject.toml") || await exists("pytest.ini")) return "pytest";
  return null;
}
