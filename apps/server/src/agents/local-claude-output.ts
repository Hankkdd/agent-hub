import { z } from "zod";
const finding = z.object({ severity: z.enum(["high", "medium", "low"]), location: z.string(), message: z.string() }).strict();
const review = z.object({ summary: z.string(), verdict: z.enum(["approve", "changes"]), findings: z.array(finding) }).strict();
export const LOCAL_REVIEW_SCHEMA = z.toJSONSchema(review, { target: "draft-7" });
export function localReviewText(value: unknown): string {
  const result = review.parse(value);
  const text = [result.summary, ...result.findings.flatMap(item => [item.location, item.message])];
  if (text.some(value => /\b(?:VERDICT|FINDINGS)\s*:/i.test(value)) ||
    (result.verdict === "changes" && !result.findings.length) || result.findings.some(item => /[\r\n\u2028\u2029]/.test(item.location + item.message))) {
    throw new Error("Invalid structured review output");
  }
  return `${result.summary}\n\nVERDICT: ${result.verdict}\nFINDINGS:\n${result.findings.map(item => `- [${item.severity}] ${item.location ? item.location + " - " : ""}${item.message}`).join("\n")}`;
}
