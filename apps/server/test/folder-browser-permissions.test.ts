import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const denial = vi.hoisted(() => ({ active: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    if (denial.active && String(args[0]).endsWith("/denied")) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    return actual.open(...args);
  } };
});
import { browseFolders } from "../src/workspace/folder-browser";
let home = "";
afterEach(async () => { denial.active = false; if (home) await rm(home, { recursive: true, force: true }); });
it("rejects permission denied navigation and omits inaccessible children", async () => {
  home = await mkdtemp(path.join(tmpdir(), "folder-permissions-"));
  await mkdir(path.join(home, "denied")); await mkdir(path.join(home, "allowed"));
  denial.active = true;
  const listing = await browseFolders(home, home);
  expect(listing.directories).toEqual(["allowed"]);
  await expect(browseFolders(path.join(home, "denied"), home)).rejects.toMatchObject({ code: "EACCES" });
});
