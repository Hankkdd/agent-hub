import { git } from "./git";

/** Only a fully committed, observable tree can establish equality across author rounds. */
export async function reviewSourceTree(cwd: string, signal?: AbortSignal): Promise<string | null> {
  const read = (args: string[]) => git(cwd, ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
    { maxBuffer: 2_000_000, timeout: 10_000, signal });
  try {
    const tree = (await read(["rev-parse", "--verify", "HEAD^{tree}"])).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) return null;
    const status = () => read(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
    if ((await status()).stdout) return null;
    // Git status can hide tracked edits behind these index flags, even with fsmonitor disabled.
    const files = (await read(["ls-files", "-v", "-z"])).stdout.split("\0").filter(Boolean);
    if (files.some(file => file[0] !== "H")) return null;
    if ((await read(["rev-parse", "--verify", "HEAD^{tree}"])).stdout.trim() !== tree || (await status()).stdout) return null;
    return signal?.aborted ? null : tree;
  } catch {
    // An oversized result, cancellation or an inaccessible repository cannot prove equality.
    return null;
  }
}
