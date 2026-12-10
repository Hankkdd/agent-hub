import type { DeployStatus } from "@agent-hub/shared";
import { descriptionLine, isDiscordWebhook, notificationContent, sendDiscord } from "../notify/discord-shared";
import type { AutoDeployDeps, CheckRun } from "./auto-deploy";

type Kind = "started" | "succeeded" | "failed" | "ci_failed" | "dirty";
interface PendingNotification { key: string; content: string; loud: boolean }
export interface DeployNotificationState {
  sent: Partial<Record<Kind, string>>;
  pending: Partial<Record<Kind, PendingNotification>>;
}
export interface DeployDiscordOptions {
  repo: string;
  webhook?: string;
  mention?: string;
  fetch?: typeof fetch;
}

// Discord text is an approved Traditional Chinese exception, as with task notifications.
export async function deployNotifications(status: DeployStatus, deps: AutoDeployDeps) {
  const options = deps.discord;
  const webhook = options?.webhook?.trim();
  if (!options || !webhook || !isDiscordWebhook(webhook)) return;
  const state = await deps.readState();
  const baseline = state.notifications === undefined;
  const notifications: DeployNotificationState = state.notifications ?? { sent: {}, pending: {} };
  const mention = /^\d{1,20}$/.test(options.mention ?? "") ? options.mention : undefined;

  function queue(kind: Kind, key: string, sha: string, lines: string[], loud: boolean) {
    if (baseline) { notifications.sent[kind] = key; return; }
    if (notifications.sent[kind] === key) return;
    const prefix = loud && mention ? `<@${mention}> ` : "";
    notifications.pending[kind] = {
      key, loud,
      content: notificationContent([`${prefix}${lines[0]}`, ...lines.slice(1)], [`提交：https://github.com/${options!.repo}/commit/${sha}`]),
    };
  }

  async function finished() {
    const last = status.last;
    if (last) {
      const key = `${last.sha} ${last.requestedAt}`;
      if (baseline) notifications.sent[last.outcome === "running" ? "started" : last.outcome] = key;
      else if (last.outcome !== "running" && notifications.sent[last.outcome] !== key) {
        let subject = [status.current, status.target, ...status.pending].find(commit => commit?.sha === last.sha)?.subject;
        if (last.outcome === "succeeded" && !subject) {
          try {
            const commit = await deps.github("GET", `commits/${last.sha}`) as { commit: { message: string } };
            subject = commit.commit.message.split(/\r?\n/, 1)[0];
          } catch { deps.log("Could not read deploy commit subject for Discord notification"); }
        }
        if (last.outcome === "succeeded" && subject !== undefined) {
          const seconds = (Date.parse(last.finishedAt ?? "") - Date.parse(last.requestedAt)) / 1000;
          queue("succeeded", key, last.sha, ["部署成功", descriptionLine("版本", `${last.sha.slice(0, 8)} ${subject ?? ""}`, 300),
            `耗時：${Number.isFinite(seconds) && seconds >= 0 ? `${Math.round(seconds)} 秒` : "未知"}`], false);
        } else if (last.outcome === "failed") {
          queue("failed", key, last.sha, ["部署失敗", `版本：${last.sha.slice(0, 8)}`,
            descriptionLine("結果", `${last.result ?? "unknown"} / ${last.exitStatus ?? "unknown"}`, 300),
            "處理：部署腳本已回復先前版本",
            `日誌：journalctl --user -u agent-hub-deploy@${last.sha}.service -n 50 --no-pager`], true);
        }
      }
    }
  }

  return {
    started(request: DeployStatus["last"]) {
      if (!request || !status.target) return;
      queue("started", `${request.sha} ${request.requestedAt}`, request.sha, ["自動部署開始",
        descriptionLine("版本", `${request.sha.slice(0, 8)} ${status.target.subject}`, 300),
        `提交數：${status.pending.length}`,
        ...status.pending.slice(0, 5).map(commit => descriptionLine("提交", commit.subject, 180))], false);
    },
    dirty() {
      if (status.target) queue("dirty", status.target.sha, status.target.sha,
        ["部署停止", "原因：正式環境工作目錄有本機變更", `目標：${status.target.sha.slice(0, 8)}`], true);
    },
    ciFailed(runs: CheckRun[]) {
      if (!status.target) return;
      queue("ci_failed", status.target.sha, status.target.sha, ["main 的 CI 失敗",
        descriptionLine("版本", `${status.target.sha.slice(0, 8)} ${status.target.subject}`, 300),
        descriptionLine("失敗檢查", runs.filter(run => run.status === "completed" && !["success", "skipped", "neutral"].includes(run.conclusion ?? "")).map(run => run.name).join("、"), 800),
        "狀態：在 main 後續提交通過 CI 前，不會部署任何更新"], true);
    },
    async flush() {
      await finished();
      // Keep one pending message per kind, so failures survive restarts without an unbounded queue.
      // Read again because GitHub reporting may have advanced its independent durable key.
      await deps.writeState({ ...await deps.readState(), notifications });
      if (baseline) return;
      for (const kind of Object.keys(notifications.pending) as Kind[]) {
        const pending = notifications.pending[kind]!;
        const accepted = await sendDiscord({ webhook: webhook!, fetch: options.fetch, log: deps.log }, pending.content, pending.loud, mention);
        if (!accepted) continue;
        notifications.sent[kind] = pending.key;
        delete notifications.pending[kind];
        await deps.writeState({ ...await deps.readState(), notifications });
      }
    },
  };
}
