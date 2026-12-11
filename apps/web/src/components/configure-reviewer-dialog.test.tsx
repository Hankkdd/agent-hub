import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { activeReviewerSession, type Task } from "@agent-hub/shared";
import { ConfigureReviewerDialog } from "./configure-reviewer-dialog";
import { AgentRow } from "./new-task-dialog";
import { setLanguage, t } from "@/i18n";
vi.mock("@/lib/client", () => ({ client: {}, label: (agent: string) => agent }));

const task: Task = {
  id: "fixture", title: "Review", workflow: "review", status: "paused", activity: null, cwd: "/tmp/fixture",
  workspace: { id: "workspace", repoPath: "/tmp/repo", worktreePath: "/tmp/fixture", branch: "fixture", baseRef: "main", baseSha: "sha", state: "active" },
  options: {}, createdAt: "", updatedAt: "",
  sessions: [{ id: "original", taskId: "fixture", agent: "claude", role: "reviewer", model: null, effort: "medium", sdkThreadId: null, status: "idle" }],
};
it("offers manual reviewer changes for paused tasks and disables running tasks in both languages", () => {
  for (const language of ["en", "zh-TW"] as const) {
    setLanguage(language);
    expect(renderToStaticMarkup(<ConfigureReviewerDialog task={task} events={[]} />)).toContain(t("reviewer.configure"));
    expect(renderToStaticMarkup(<ConfigureReviewerDialog task={{ ...task, status: "running" }} events={[]} />)).toContain('disabled=""');
    expect(renderToStaticMarkup(<ConfigureReviewerDialog task={{ ...task, workflow: "chat" }} events={[]} />)).toBe("");
    expect(renderToStaticMarkup(<ConfigureReviewerDialog task={{ ...task, workspace: null }} events={[]} />)).toBe("");
  }
  setLanguage("en");
});
it("selects the persisted reviewer and refuses an invalid selector instead of falling back to an old reviewer", () => {
  const updated = { ...task, options: { activeReviewerSessionId: "replacement" }, sessions: [...task.sessions,
    { ...task.sessions[0]!, id: "replacement", agent: "codex" as const }] };
  expect(activeReviewerSession(updated)?.agent).toBe("codex");
  expect(activeReviewerSession({ ...updated, options: { activeReviewerSessionId: "missing" } })).toBeUndefined();
  expect(renderToStaticMarkup(<ConfigureReviewerDialog task={{ ...updated, options: { activeReviewerSessionId: "missing" } }} events={[]} />)).toBe("");
});

it("disables effort for the provider default only in reviewer configuration", () => {
  const models = [
    { id: "default", label: "Provider default", effortLevels: ["low", "high"] as ("low" | "high")[] },
    { id: "specific", label: "Specific", effortLevels: ["low", "high"] as ("low" | "high")[] },
  ];
  const render = (model: string, catalog: typeof models, restricted = true) => renderToStaticMarkup(
    <AgentRow label="Reviewer" value={{ agent: "codex", model, effort: "high" }} models={catalog}
      requireExplicitModelForEffort={restricted} onChange={() => {}} />,
  );
  for (const catalog of [models, models.slice(1)]) {
    expect(render("", catalog)).toContain('disabled=""');
    expect(render("", catalog)).toContain(t("common.default"));
    expect(render("specific", catalog)).not.toContain('disabled=""');
    expect(render("", catalog, false)).not.toContain('disabled=""');
  }
});
