import type { ReviewNoProgress } from "@agent-hub/shared";
import { t } from "@/i18n";

export function ReviewProgressStop({ event }: { event: ReviewNoProgress }) {
  return (
    <div className="rounded-md border border-amber-500/50 bg-amber-500/5 px-3 py-2 text-sm">
      <div className="font-medium">{t("review.noProgressTitle", { round: event.round })}</div>
      <p className="mt-1">{t(event.reason === "tests_failed" ? "review.noProgressTests" : "review.noProgressChanges")}</p>
      <p className="mt-1 text-muted-foreground">{t("review.noProgressContinue")}</p>
    </div>
  );
}
