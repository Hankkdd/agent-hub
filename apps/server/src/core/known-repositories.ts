import fs from "node:fs";
import path from "node:path";
import type { KnownRepositories, Task } from "@agent-hub/shared";
import { repoPath } from "./repo-settings";

export function knownRepositories(dataDir: string, tasks: Task[]): KnownRepositories {
  const paths = new Set<string>();
  let error = false;
  const add = (value: string) => {
    if ((!path.isAbsolute(value) && value !== "~" && !value.startsWith("~/")) || /[\0\r\n]/.test(value) || value.length > 4096) { error = true; return; }
    paths.add(repoPath(value));
  };
  try {
    const entries: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, "repos.json"), "utf8"));
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid configuration");
    for (const key of Object.keys(entries)) add(key);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") error = true;
  }
  for (const task of tasks) {
    const source = task.workflow === "plan" ? task.cwd : (task.workflow === "implement" || task.workflow === "review") ? task.workspace?.repoPath : null;
    if (source) add(source);
  }
  return { repositories: [...paths].sort().map((repository) => ({ path: repository, name: path.basename(repository) || repository })), error };
}
