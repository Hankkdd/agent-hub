import { CODING_AGENTS, type CodingAgent } from "@agent-hub/shared";
import { useState } from "react";
import { activeReviewerSession, type ModelCatalog, type Task, type TaskEvent } from "@agent-hub/shared";
import { client } from "@/lib/client";
import { t, useLanguage } from "@/i18n";
import { AgentRow } from "./new-task-dialog";
import type { AgentChoice } from "./new-task-defaults";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export function ConfigureReviewerDialog({ task, events }: { task: Task; events: TaskEvent[] }) {
  useLanguage();
  const [open, setOpen] = useState(false);
  const [expected, setExpected] = useState<string>();
  const [choice, setChoice] = useState<AgentChoice>({ agent: "codex", model: "", effort: "medium" });
  const [models, setModels] = useState<ModelCatalog>();
  const [reason, setReason] = useState("");
  const [resume, setResume] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const reviewer = activeReviewerSession(task);
  if (task.workflow !== "review" || !reviewer || task.workspace?.state !== "active") return null;
  const incompatible = !(task.status === "idle" || (task.status === "paused" && !!task.options.quotaPause)) ||
    events.some(e => e.type === "waiting_user" && !e.answer);
  return <>
    <Button size="sm" variant="outline" disabled={incompatible} onClick={() => {
      setExpected(reviewer.id); setChoice({ agent: reviewer.agent, model: reviewer.model ?? "", effort: reviewer.effort ?? "medium" });
      setReason(""); setError(undefined); setResume(true); setOpen(true);
      void client.models().then(setModels, e => setError(String(e)));
    }}>{t("reviewer.configure")}</Button>
    <Dialog open={open} onOpenChange={value => { if (!pending) setOpen(value); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{t("reviewer.configure")}</DialogTitle><DialogDescription>{t("reviewer.description")}</DialogDescription></DialogHeader>
        <AgentRow requireExplicitModelForEffort label={t("role.reviewerValue")} value={choice} models={models?.[choice.agent]} agents={CODING_AGENTS.filter(a => models?.[a] !== undefined)} onChange={setChoice} />
        <Label htmlFor="reviewer-reason">{t("reviewer.reason")}</Label>
        <Input id="reviewer-reason" value={reason} maxLength={1000} onChange={e => setReason(e.target.value)} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resume} onChange={e => setResume(e.target.checked)} />{t("reviewer.resume")}</label>
        {expected !== reviewer.id && <p role="status">{t("handoff.changed")}</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <DialogFooter><Button disabled={pending || incompatible || expected !== reviewer.id || !reason.trim() || !models} onClick={() => {
          const model = models?.[choice.agent]?.find(m => m.id === (choice.model || "default"));
          setPending(true); setError(undefined);
          void client.configureReviewer(task.id, { expectedSessionId: reviewer.id, agent: choice.agent as CodingAgent,
            model: choice.model, effort: choice.model.trim() && model?.effortLevels?.length ? choice.effort : undefined, reason, resume })
            .then(() => setOpen(false), e => setError(String(e))).finally(() => setPending(false));
        }}>{pending ? t("reviewer.saving") : t("reviewer.confirm")}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
