// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskPrefill } from "./new-task-dialog";
import type { RepoSettings } from "@agent-hub/shared";
import { NewTaskDialog } from "./new-task-dialog";

const api = vi.hoisted(() => ({ suggestRepositories: vi.fn(), browseFolders: vi.fn(), repositories: vi.fn(), repoSettings: vi.fn(), models: vi.fn(), googleStatus: vi.fn() }));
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
  Select: ({ children, value, onValueChange }: { children: ReactNode; value: string; onValueChange: (value: string) => void }) => <div>{value === "review" && <button onClick={() => onValueChange("implement")}>Select implement</button>}{children}</div>,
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
async function render(open = true, taskPrefill: TaskPrefill = prefill) {
  await act(async () => { root.render(<NewTaskDialog open={open} onOpenChange={vi.fn()} onCreate={onCreate} prefill={taskPrefill} />); });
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

async function click(label: string) { await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === label)!.click(); }); }
const suggestion = { suggestions: [{ name: "matched", path: "/matched/repo", reason: "Matches the service" }] };
it("suggests on empty-repository submit and requires another submit after selection and settings lookup", async () => {
  api.suggestRepositories.mockResolvedValue(suggestion);
  await render(); await input(field("newTask.repository"), "");
  expect(container.textContent).toContain("newTask.suggestRepository");
  await click("newTask.start"); expect(onCreate).not.toHaveBeenCalled();
  expect(api.suggestRepositories).toHaveBeenCalledWith("Implement it");
  expect(container.textContent).toContain("Matches the service");
  await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Matches the service"))!.click(); });
  expect(field("newTask.repository").value).toBe("/matched/repo");
  expect(onCreate).not.toHaveBeenCalled(); await advance();
  expect(api.repoSettings).toHaveBeenLastCalledWith("/matched/repo");
  expect(container.textContent).not.toContain("newTask.suggestRepository");
  await click("newTask.start"); expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ repoPath: "/matched/repo" }));
});
it("shows the button only for an empty repository with a nonempty request", async () => {
  await render(); expect(container.textContent).not.toContain("newTask.suggestRepository");
  await input(field("newTask.repository"), ""); expect(container.textContent).toContain("newTask.suggestRepository");
  await act(async () => { const textarea = container.querySelector("textarea")!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "  "); textarea.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(container.textContent).not.toContain("newTask.suggestRepository");
});
it("renders loading, empty and error states and keeps manual entry available", async () => {
  const pending = deferred<typeof suggestion>(); api.suggestRepositories.mockReturnValueOnce(pending.promise);
  await render(); await input(field("newTask.repository"), ""); await click("newTask.suggestRepository");
  expect(container.textContent).toContain("newTask.suggestingRepository");
  expect([...container.querySelectorAll("button")].find(b => b.textContent === "newTask.start")!.disabled).toBe(true);
  await act(async () => { pending.resolve({ suggestions: [] }); await pending.promise; });
  expect(container.textContent).toContain("newTask.noMatchingRepository");
  api.suggestRepositories.mockRejectedValueOnce(new Error("offline")); await click("newTask.suggestRepository");
  expect(container.textContent).toContain("newTask.suggestionError");
  await input(field("newTask.repository"), "/manual"); await advance();
  expect(api.repoSettings).toHaveBeenLastCalledWith("/manual");
});
it("ignores an old suggestion after manual selection", async () => {
  const pending = deferred<typeof suggestion>(); api.suggestRepositories.mockReturnValueOnce(pending.promise);
  await render(); await input(field("newTask.repository"), ""); await click("newTask.suggestRepository");
  await input(field("newTask.repository"), "/manual");
  await act(async () => { pending.resolve(suggestion); await pending.promise; });
  expect(field("newTask.repository").value).toBe("/manual");
  await input(field("newTask.repository"), ""); expect(container.textContent).not.toContain("Matches the service");
});
it("prefills detected tests, labels them, preserves edits including clearing, and submits the field", async () => {
  api.repoSettings.mockResolvedValue({ detectedTestCommand: "go test ./..." });
  await render(); await advance();
  const testField = () => container.querySelector('input[placeholder="newTask.testPlaceholder"]') as HTMLInputElement;
  expect(testField().value).toBe("go test ./..."); expect(container.textContent).toContain("newTask.detected");
  await input(testField(), "custom test"); expect(container.textContent).not.toContain("newTask.detected");
  await choose("/two/alpha"); await advance(); expect(testField().value).toBe("custom test");
  await input(testField(), ""); await choose("/one/alpha"); await advance(); expect(testField().value).toBe("");
  await click("newTask.start"); expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ testCommand: "" }));
});
it("prefers configured tests over detection", async () => {
  api.repoSettings.mockResolvedValue({ testCommand: "configured test", detectedTestCommand: "pytest" });
  await render(); await advance();
  expect((container.querySelector('input[placeholder="newTask.testPlaceholder"]') as HTMLInputElement).value).toBe("configured test");
  expect(container.textContent).not.toContain("newTask.detected");
});

it("prefills and submits detected tests for implement even without configured settings", async () => {
  api.repoSettings.mockResolvedValue({ detectedTestCommand: "cargo test" });
  await render(); await advance(); await click("Select implement");
  expect((container.querySelector('input[placeholder="newTask.testPlaceholder"]') as HTMLInputElement).value).toBe("cargo test");
  expect(container.textContent).toContain("newTask.detected");
  await click("newTask.start");
  expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ workflow: "implement", testCommand: "cargo test" }));
});

it.each(["prefilled test", "pytest", ""])("does not label the prefilled test command %j as detected", async command => {
  api.repoSettings.mockResolvedValue({ detectedTestCommand: "pytest" });
  await render(true, { ...prefill, testCommand: command }); await advance();
  expect((container.querySelector('input[placeholder="newTask.testPlaceholder"]') as HTMLInputElement).value).toBe(command);
  expect(container.textContent).not.toContain("newTask.detected");
});
