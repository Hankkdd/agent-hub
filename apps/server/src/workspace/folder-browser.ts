import { constants } from "node:fs";
import { open, realpath, readdir, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const LIMIT = 200;
export const inside = (home: string, target: string) => target === home || target.startsWith(home === path.sep ? home : home + path.sep);

/** Open each canonical component without following links, anchored to the preceding descriptor. */
export async function openDirectory(home: string, target: string) {
  let handle = await open(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of path.relative(home, target).split(path.sep).filter(Boolean)) {
      const next = await open(`/proc/self/fd/${handle.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await handle.close();
      handle = next;
    }
    if (await realpath(`/proc/self/fd/${handle.fd}`) !== target) throw new Error("Directory changed");
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function browseFolders(requested?: string, homePath = homedir()) {
  const home = await realpath(homePath);
  if (requested !== undefined && (!path.isAbsolute(requested) || requested.includes("\0") || requested.split(/[\\/]/).includes("..") || requested.length > 4096)) throw new Error("Invalid path");
  const input = requested ?? home;
  if (!inside(home, input)) throw new Error("Invalid path");
  const target = await realpath(input);
  if (!inside(home, target)) throw new Error("Invalid path");
  const dir = await openDirectory(home, target);
  try {
    const anchor = `/proc/self/fd/${dir.fd}`;
    const names = await readdir(anchor, { withFileTypes: true });
    const directories: string[] = [];
    let truncated = false;
    for (const entry of names) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try {
        const child = await realpath(`${anchor}/${entry.name}`);
        if (!inside(home, child)) continue;
        const opened = await openDirectory(home, child);
        await opened.close();
        if (directories.length === LIMIT) { truncated = true; break; }
        directories.push(entry.name);
      } catch { /* A child can disappear or be inaccessible while listing. */ }
    }
    directories.sort((a, b) => a.localeCompare(b));
    let isGitRoot = false;
    try {
      const marker = await lstat(`${anchor}/.git`);
      if (marker.isDirectory()) isGitRoot = true;
      else if (marker.isFile() && marker.size <= 4096) {
        const gitFile = await open(`${anchor}/.git`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!(await gitFile.stat()).isFile()) throw new Error("Invalid Git marker");
          const buffer = Buffer.alloc(4096);
          const { bytesRead } = await gitFile.read(buffer, 0, buffer.length, 0);
          isGitRoot = /^gitdir: [^\r\n]+\r?\n?$/.test(buffer.toString("utf8", 0, bytesRead));
        } finally { await gitFile.close(); }
      }
    } catch { /* No accessible Git marker. */ }
    if (await realpath(anchor) !== target) throw new Error("Directory changed");
    return { path: target, parent: target === home ? null : path.dirname(target), directories, isGitRoot, truncated };
  } finally { await dir.close(); }
}
