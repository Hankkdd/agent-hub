import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultAgent, type WorkflowId, type Task } from "@agent-hub/shared";
import { taskAgents, defaults } from "./new-task-defaults";
import { handoffControlState } from "./switch-agent-dialog";
import { Composer } from "./composer";
import { quotaPauseText } from "./status";
import { t } from "@/i18n";

vi.mock("@/lib/client", () => ({ client: {}, label: () => "Fixture" }));

it("shows local only when configured and only in its supported task workflows", () => {
  for (const workflow of ["chat", "plan", "implement", "review"] as WorkflowId[]) {
    expect(taskAgents(workflow, false, true)).toContain("local");
    expect(taskAgents(workflow, true, false)).not.toContain("local");
  }
  for (const workflow of ["video", "room", "custom"] as WorkflowId[]) expect(taskAgents(workflow, true, true)).not.toContain("local");
  expect(defaults("review").main.agent).toBe("codex"); expect(defaultAgent("review", "reviewer")).toBe("claude");
});
it("labels the local runtime and its text-only requirements through the dictionary", () => {
  expect(quotaPauseText({ agent: "local", resetsAt: null })).toContain(t("agent.local"));
  expect(t("agent.local")).toContain("Claude Code"); expect(t("newTask.localHint")).toContain("Claude Code");
});
it("disables picture attachment for a text-only local task", () => {
  const html = renderToStaticMarkup(<Composer textOnly running={false} onSend={async () => {}} />);
  expect(html).toContain(t("composer.attachPictures"));
  expect(html).toMatch(/<button[^>]+disabled[^>]+aria-label=/);
});
it("keeps cross-provider handoff unavailable for local while native session resume is supported", () => {
  const task = { workflow: "chat", options: {}, sessions: [{ id: "s", agent: "local", role: "main" }] } as Task;
  expect(handoffControlState(task, []).eligible).toBe(false);
});
