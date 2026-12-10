// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FolderBrowser } from "./folder-browser";
const api = vi.hoisted(() => ({ browseFolders: vi.fn() }));
vi.mock("@/lib/client", () => ({ client: api }));
vi.mock("@/i18n", () => ({ t: (key: string) => key }));
const home = { path: "/home/test", parent: "/home", directories: ["repo", "empty"], isGitRoot: false, truncated: false };
function deferred() { let resolve!: (value: typeof home) => void; const promise = new Promise<typeof home>(r => { resolve = r; }); return { promise, resolve }; }
it("navigates, ignores stale results, reports errors and selects a repository", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const old = deferred();
  api.browseFolders.mockResolvedValueOnce(home).mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...home, path: "/home/test/empty", parent: home.path, directories: [] }).mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce({ ...home, path: "/home/test/repo", parent: home.path, directories: [], isGitRoot: true });
  const selected = vi.fn(), container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const click = async (label: string) => { const button = [...container.querySelectorAll("button")].find(b => b.textContent === label)!; await act(async () => { button.click(); }); };
  await act(async () => { root.render(<FolderBrowser onSelect={selected} />); });
  await click("folder.open"); await click("repo"); expect(container.textContent).toContain("folder.loading");
  await click("folder.up"); expect(container.textContent).toContain("folder.empty");
  await act(async () => { old.resolve({ ...home, path: "/stale" }); await old.promise; }); expect(container.textContent).not.toContain("/stale");
  await click("folder.up"); expect(container.textContent).toContain("folder.error");
  await click("folder.retry"); expect(container.textContent).toContain("folder.gitRoot");
  await click("folder.select"); expect(selected).toHaveBeenCalledWith("/home/test/repo");
  await act(async () => root.unmount()); container.remove();
});
it("keeps keyboard focus in the browser during navigation, errors, retry and selection", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const pending = deferred();
  api.browseFolders.mockReset().mockResolvedValueOnce(home).mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce({ ...home, path: "/home/test/repo", parent: home.path, directories: [], isGitRoot: true, truncated: true });
  const selected = vi.fn(), container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label)!;
  const activate = async (label: string) => { const target = button(label); target.focus(); await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); target.click(); }); };
  const heading = () => container.querySelector<HTMLElement>('p[tabindex="-1"]')!;
  await act(async () => { root.render(<FolderBrowser onSelect={selected} />); });
  await activate("folder.open"); await activate("repo");
  expect(document.activeElement).toBe(heading()); expect(container.textContent).toContain("folder.loading");
  await act(async () => { pending.resolve({ ...home, path: "/home/test/repo", parent: home.path }); await pending.promise; });
  expect(document.activeElement).toBe(heading());
  await activate("folder.up"); expect(document.activeElement).toBe(heading()); expect(container.querySelector('[role="alert"]')?.textContent).toContain("folder.error");
  await activate("folder.retry"); expect(api.browseFolders).toHaveBeenLastCalledWith(home.path); expect(document.activeElement).toBe(heading());
  expect(container.textContent).toContain("folder.truncated");
  await activate("folder.select"); expect(selected).toHaveBeenCalledWith("/home/test/repo"); expect(document.activeElement).toBe(button("folder.open"));
  await act(async () => root.unmount()); container.remove();
});
