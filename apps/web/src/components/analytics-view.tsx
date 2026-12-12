import { useEffect, useRef, useState } from "react";
import { t, useLanguage } from "@/i18n";
import { client } from "@/lib/client";
import type { AnalyticsPeriod, AnalyticsQuery, AnalyticsResponse } from "@/lib/analytics";
import { statusLabel } from "./status";
import { PhoneBack } from "./phone-back";

export function AnalyticsView({ onBack, onTask, api = client }: { onBack: () => void; onTask: (id: string) => void; api?: { analytics(query: AnalyticsQuery): Promise<AnalyticsResponse> } }) {
  useLanguage();
  const [period, setPeriod] = useState<AnalyticsPeriod>("30d");
  const [project, setProject] = useState("all");
  const [projects, setProjects] = useState<AnalyticsResponse["projects"]>([]);
  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [items, setItems] = useState<AnalyticsResponse["evidence"]["items"]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const request = useRef(0);
  useEffect(() => {
    let active = true;
    const id = ++request.current;
    api.analytics({ period, project }).then(result => {
      if (!active || request.current !== id) return;
      setProjects(previous => {
        const selected = previous.find(option => option.id === project);
        return selected && !result.projects.some(option => option.id === project) ? [...result.projects, selected] : result.projects;
      });
      setData(result); setItems(result.evidence.items); setCursor(result.evidence.nextCursor); setLoading(false); setError(false);
    }).catch(() => { if (active && request.current === id) { setLoading(false); setError(true); } });
    return () => { active = false; };
  }, [api, period, project, retry]);
  const reset = () => { request.current++; setLoading(true); setError(false); setData(null); setItems([]); setCursor(null); };
  const more = () => {
    if (cursor === null || loading) return;
    const id = ++request.current;
    setLoading(true); setError(false);
    api.analytics({ period, project, cursor }).then(result => {
      if (request.current !== id) return;
      setItems(previous => [...previous, ...result.evidence.items]); setCursor(result.evidence.nextCursor); setLoading(false);
    }).catch(() => { if (request.current === id) { setLoading(false); setError(true); } });
  };
  const value = (n: number | null) => n === null ? t("analytics.missing") : n.toLocaleString();
  return <div className="min-h-0 flex-1 overflow-auto p-4 md:p-6">
    <div className="md:hidden"><PhoneBack onBack={onBack} /></div>
    <h1 className="text-xl font-semibold">{t("analytics.title")}</h1>
    <div className="my-4 flex flex-wrap gap-4">
      <label>{t("analytics.period")} <select className="rounded border bg-background p-2" value={period} onChange={e => { reset(); setPeriod(e.target.value as AnalyticsPeriod); }}>{(["7d", "30d", "90d", "all"] as const).map(p => <option key={p} value={p}>{t(`analytics.${p}`)}</option>)}</select></label>
      <label>{t("analytics.project")} <select className="rounded border bg-background p-2 max-w-64" value={project} onChange={e => { reset(); setProject(e.target.value); }}><option value="all">{t("analytics.allProjects")}</option><option value="other">{t("analytics.other")}</option>{projects.filter(p => p.id !== "other" && p.id !== "all").map(p => <option key={p.id} value={p.id}>{p.name ?? p.id}{p.pathHint ? ` · ${p.pathHint}` : ""}</option>)}{project !== "all" && project !== "other" && !projects.some(p => p.id === project) && <option value={project}>{project}</option>}</select></label>
    </div>
    <p className="mb-4 text-sm text-muted-foreground">{t("analytics.definitions")}</p>
    {loading && <p role="status">{t("analytics.loading")}</p>}
    {error && <div role="alert">{t("analytics.error")} <button className="underline" onClick={() => { if (data && cursor !== null) more(); else { reset(); setRetry(n => n + 1); } }}>{t("analytics.retry")}</button></div>}
    {data && <div className="space-y-5">
      <p>{t("analytics.bounds", { start: data.window.start ?? t("analytics.beginning"), end: data.window.end })}</p>
      <section><h2 className="font-semibold">{t("analytics.tasks")}: {value(data.tasks.created)}</h2><p>{t("analytics.statuses")}: {Object.entries(data.tasks.statuses).map(([status, count]) => `${statusLabel(status)}: ${value(count)}`).join(", ") || t("analytics.missing")}</p><p>{t("analytics.unrecorded")}: {value(data.tasks.unrecordedUsageTasks)}</p></section>
      <section><h2 className="font-semibold">{t("analytics.tests")}</h2><p>{t("analytics.passed")}: {value(data.tests.passed)} · {t("analytics.failed")}: {value(data.tests.failed)} · {t("analytics.unknown")}: {value(data.tests.unknown)}</p></section>
      <section><h2 className="font-semibold">{t("analytics.reviews")}</h2><p>{t("analytics.approve")}: {value(data.reviews.approve)} · {t("analytics.changes")}: {value(data.reviews.changes)}</p></section>
      <section><h2 className="font-semibold">{t("analytics.usage")}</h2><p>{t("analytics.started")}: {value(data.usage.started)} · {t("analytics.finished")}: {value(data.usage.finished)} · {t("analytics.unknownCalls")}: {value(data.usage.unknown)} · {t("analytics.unavailable")}: {value(data.usage.unavailable)} · {t("analytics.partial")}: {value(data.usage.partial)}</p><p>{t("analytics.known")}: {t("analytics.input")} {value(data.usage.input)} · {t("analytics.output")} {value(data.usage.output)}</p><p>{t("analytics.intervals")}: {value(data.usage.intervals)} · {t("analytics.excluded")}: {value(data.usage.excludedIntervals)}</p><p>{t("analytics.intervalKnown")}: {t("analytics.input")} {value(data.usage.intervalInput)} · {t("analytics.output")} {value(data.usage.intervalOutput)}</p></section>
      <section><h2 className="font-semibold">{t("analytics.evidence")}</h2>{items.length === 0 && <p>{t("analytics.empty")}</p>}<ul className="space-y-3">{items.map((item, index) => <li key={`${item.taskId}:${item.eventId}:${item.seq}:${index}`} className="rounded border p-3"><button className="text-left underline" onClick={() => onTask(item.taskId)}>{item.title} — {t("analytics.task")}</button><p>{t(`analytics.kind.${item.kind}`)} · {item.observedAt} {item.eventId !== null && t("analytics.event", { id: item.eventId, seq: item.seq ?? t("analytics.missing") })}</p>{item.codex && <p>{t("analytics.codex")}: {t("analytics.input")} {value(item.codex.input)} · {t("analytics.output")} {value(item.codex.output)} · {t("analytics.cached")} {value(item.codex.cachedInput)}</p>}</li>)}</ul>{cursor !== null && !error && <button className="mt-3 rounded border p-2" disabled={loading} onClick={more}>{t("analytics.next")}</button>}</section>
    </div>}
  </div>;
}
