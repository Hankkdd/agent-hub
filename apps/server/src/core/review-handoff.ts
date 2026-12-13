import type { Session, TaskEvent } from "@agent-hub/shared";

/** Reconstruct delivery from durable events; a failed or changed native thread needs a fresh handoff. */
export function reviewerHandoff(history: TaskEvent[], reviewer: Session): string {
  const configured = history.findLast(event => event.type === "reviewer_configured");
  if (!configured) return "";
  const finished = history.findLast(event => event.type === "invocation_finished" && event.sessionId === reviewer.id &&
    event.role === "reviewer" && event.purpose === "workflow" && !event.operationId);
  const acknowledged = finished?.type === "invocation_finished" && finished.seq > configured.seq &&
    finished.status === "success" && finished.provider === reviewer.agent && !!reviewer.sdkThreadId &&
    finished.threadId === reviewer.sdkThreadId && history.some(event => event.type === "review_result" &&
      event.sessionId === reviewer.id && !event.operationId && event.seq > finished.seq);
  if (acknowledged) return "";
  // A later model reply is not proof that an earlier finding was resolved. Preserve every distinct finding.
  const findings = new Map(history.flatMap(event => event.type === "review_result" && !event.operationId
    ? event.findings.map(finding => [JSON.stringify(finding), finding] as const) : []));
  return findings.size
    ? `\nPrevious findings (historical; verify against the complete current change, including whether already resolved):\n${JSON.stringify([...findings.values()])}`
    : "";
}
