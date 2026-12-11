import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Task, TaskEvent } from "@agent-hub/shared";
import { setLanguage, t } from "@/i18n";
import { ChatTab } from "./chat-tab";
import { activityLabel } from "./status";

vi.mock("@/lib/client", () => ({ client: {}, label: (value: string) => value }));
afterEach(() => setLanguage("zh-TW"));

it.each(["en", "zh-TW"] as const)("renders durable stop reasons and continuation guidance in %s", language => {
  setLanguage(language);
  const task = { id: "task", workflow: "review", options: {}, sessions: [] } as unknown as Task;
  for (const reason of ["review_changes", "tests_failed"] as const) {
    const event: TaskEvent = { id: "stop", taskId: task.id, sessionId: "author", seq: 10, createdAt: "",
      type: "review_no_progress", reason, round: 2, checkpointId: "checkpoint", reviewEventId: "review",
      testEventId: reason === "tests_failed" ? "test" : null, sourceTree: "tree", authorStartSeq: 8, authorEndSeq: 9 };
    const html = renderToStaticMarkup(<ChatTab task={task} events={[event]} onSelectTask={() => {}} />);
    expect(html).toContain(t("review.noProgressTitle", { round: 2 }));
    expect(html).toContain(t(reason === "tests_failed" ? "review.noProgressTests" : "review.noProgressChanges"));
    expect(html).toContain(t("review.noProgressContinue"));
    expect(html).not.toContain("checkpoint");
  }
  expect(activityLabel("Review stopped: tests remain failed with no source changes or new evidence. Reply to continue.")).toBe(t("review.noProgressTestsActivity"));
  expect(activityLabel("Review stopped: no source changes or new evidence after requested changes. Reply to continue.")).toBe(t("review.noProgressChangesActivity"));
});
