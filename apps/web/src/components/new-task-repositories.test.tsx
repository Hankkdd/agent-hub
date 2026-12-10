// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RepoSettings } from "@agent-hub/shared";
import { NewTaskDialog } from "./new-task-dialog";

const api = vi.hoisted(() => ({ browseFolders: vi.fn(), repositories: vi.fn(), repoSettings: vi.fn(), models: vi.fn(), googleStatus: vi.fn() }));
vi.mock("@/lib/client", () => ({ client: api }));
vi.mock("@/i18n", () => ({ t: (key: string) => key, useLanguage: () => {} }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null, SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const prefill = { title: "Example", message: "Implement it", repoPath: "/repos/start" };
const repositories = { repositories: [{ name: "alpha", path: "/one/alpha" }, { name: "alpha", path: "/two/alpha" }], error: false };
let container: HTMLDivElement, root: Root;
const onCreate = vi.fn().mockResolvedValue(undefined);
async function render(open = true) {
  await act(async () => { root.render(<NewTaskDialog open={open} onOpenChange={vi.fn()} onCreate={onCreate} prefill={prefill} />); });
}
function field(label: string): HTMLInputElement { return container.querySelector(`input[aria-label="${label}"]`)!; }
function list(): HTMLSelectElement { return container.querySelector('select[aria-label="newTask.knownRepositories"]')!; }
async function input(element: HTMLInputElement, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function choose(value: string) { await act(async () => { list().value = value; list().dispatchEvent(new Event("change", { bubbles: true })); }); }
async function advance() { await act(async () => { await vi.advanceTimersByTimeAsync(260); }); }
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); localStorage.clear();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  api.repositories.mockResolvedValue(repositories); api.repoSettings.mockResolvedValue(null);
  api.models.mockResolvedValue({}); api.googleStatus.mockResolvedValue(null);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); });

it("loads and searches repositories, selects the same repository again after manual entry, and submits it", async () => {
  await render(); await advance();
  expect(api.repositories).toHaveBeenCalledTimes(1);
  expect(list().textContent).toContain("alpha — /one/alpha");
  await input(field("newTask.searchRepositories"), "TWO");
  expect(list().textContent).not.toContain("/one/alpha");
  await choose("/two/alpha"); expect(field("newTask.repository").value).toBe("/two/alpha");
  await input(field("newTask.repository"), "/manual"); expect(field("newTask.repository").value).toBe("/manual");
  expect(list().value).toBe("");
  await choose("/two/alpha"); await advance();
  expect(field("newTask.repository").value).toBe("/two/alpha");
  expect(api.repoSettings).toHaveBeenLastCalledWith("/two/alpha");
  const start = [...container.querySelectorAll("button")].find(b => b.textContent === "newTask.start")!;
  await act(async () => { start.click(); });
  expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ repoPath: "/two/alpha", workflow: "review" }));
});

it("shows list errors without blocking manual input or discarding partial results", async () => {
  api.repositories.mockResolvedValueOnce({ ...repositories, error: true });
  await render(); expect(container.querySelector('[role="alert"]')?.textContent).toBe("newTask.repositoriesError");
  expect(list().textContent).toContain("/one/alpha");
  await input(field("newTask.repository"), "/manual"); await advance();
  expect(api.repoSettings).toHaveBeenLastCalledWith("/manual");
  expect(field("newTask.repository").value).toBe("/manual");
});

it("shows a failed request and keeps manual entry usable", async () => {
  api.repositories.mockRejectedValueOnce(new Error("offline")); await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("newTask.repositoriesError");
  await input(field("newTask.repository"), "/manual"); await advance();
  expect(api.repoSettings).toHaveBeenLastCalledWith("/manual");
});

it("ignores a cancelled repository request after closing and reopening", async () => {
  const old = deferred<typeof repositories>(); api.repositories.mockReturnValueOnce(old.promise).mockResolvedValueOnce(repositories);
  await render(); await render(false); await render();
  await act(async () => { old.resolve({ repositories: [{ name: "old", path: "/old" }], error: true }); await old.promise; });
  expect(list().textContent).toContain("/one/alpha"); expect(list().textContent).not.toContain("/old");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("does not apply a delayed settings response for A after switching to B", async () => {
  const old = deferred<RepoSettings | null>();
  api.repoSettings.mockImplementation((path: string) => path === "/one/alpha" ? old.promise : Promise.resolve(path === "/two/alpha" ? { testCommand: "test B", base: "origin/b" } : null));
  await render(); await choose("/one/alpha"); await advance();
  await choose("/two/alpha"); await advance();
  expect(container.querySelector('input[placeholder="origin/b"]')).not.toBeNull();
  expect([...container.querySelectorAll("input")].some(x => x.value === "test B")).toBe(true);
  await act(async () => { old.resolve({ testCommand: "test A", base: "origin/a" }); await old.promise; });
  expect(container.querySelector('input[placeholder="origin/b"]')).not.toBeNull();
  expect([...container.querySelectorAll("input")].some(x => x.value === "test B")).toBe(true);
  expect(field("newTask.repository").value).toBe("/two/alpha");
});

it("shows settings errors and blocks creation while leaving the manual path editable", async () => {
  api.repositories.mockResolvedValueOnce({ ...repositories, error: true });
  api.repoSettings.mockRejectedValue(new Error("Invalid repos.json"));
  await render(); await input(field("newTask.repository"), "/manual"); await advance();
  expect(container.textContent).toContain("Invalid repos.json");
  expect([...container.querySelectorAll("button")].find(b => b.textContent === "newTask.start")?.disabled).toBe(true);
  await input(field("newTask.repository"), "/another");
  expect(field("newTask.repository").value).toBe("/another");
});

it("preserves manual and known selection around browsing and applies a selected folder to settings and creation", async () => {
  api.browseFolders.mockResolvedValue({ path: "/home/repo", parent: "/home", directories: [], isGitRoot: true, truncated: true });
  await render(); await choose("/two/alpha"); await input(field("newTask.repository"), "/manual");
  const click = async (label: string) => { await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === label)!.click(); }); };
  await click("folder.open"); expect(field("newTask.repository").value).toBe("/manual"); expect(container.textContent).toContain("folder.truncated");
  await click("folder.close"); expect(field("newTask.repository").value).toBe("/manual");
  await choose("/two/alpha"); expect(field("newTask.repository").value).toBe("/two/alpha");
  await click("folder.open"); await click("folder.select"); await advance();
  expect(field("newTask.repository").value).toBe("/home/repo"); expect(api.repoSettings).toHaveBeenLastCalledWith("/home/repo");
  await click("newTask.start"); expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ repoPath: "/home/repo", workflow: "review" }));
});
