export type AnswerFormat = "diagnosis" | "review";
export function answerFormat(fixture: string): AnswerFormat | undefined {
  return fixture === "diagnosis" || fixture === "review" ? fixture : undefined;
}
/** Describe legal answers, never the expected finding or evidence paths. */
export function answerSchema(format: AnswerFormat): Record<string, unknown> {
  const properties = format === "diagnosis"
    ? { rootCause: { type: "string", enum: ["port_mismatch", "crash", "unknown"] }, evidence: { type: "array", items: { type: "string" } } }
    : { verdict: { type: "string", enum: ["APPROVED", "CHANGES_REQUESTED"] }, findings: { type: "array", items: { type: "string" } } };
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}
/** Render native typed output; do not salvage Markdown or search prose for an answer. */
export function renderStructuredAnswer(format: AnswerFormat, value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const keys = format === "diagnosis" ? ["rootCause", "evidence"] : ["verdict", "findings"];
  if (Object.keys(object).length !== keys.length || !keys.every(key => Object.hasOwn(object, key))) return null;
  const choice = object[keys[0]!], entries = object[keys[1]!];
  const choices = format === "diagnosis" ? ["port_mismatch", "crash", "unknown"] : ["APPROVED", "CHANGES_REQUESTED"];
  if (typeof choice !== "string" || !choices.includes(choice) || !Array.isArray(entries) || !entries.every(item => typeof item === "string")) return null;
  if (format === "review" && entries.some(item => /(?:^|[\r\n\u2028\u2029])\s*(?:VERDICT|FINDINGS):/.test(item))) return null;
  return format === "diagnosis" ? JSON.stringify({ rootCause: choice, evidence: entries }) : `VERDICT: ${choice}\nFINDINGS:\n${entries.join("\n")}`;
}

/** Accept only an explicit terminal object or unambiguous presentation markers. */
export function decodeTextAnswer(format: AnswerFormat, text: string): string | null {
  try { return renderStructuredAnswer(format, JSON.parse(text)); } catch { /* Inspect the supported text envelopes below. */ }
  if (format === "diagnosis") {
    const fences = [...text.matchAll(/^[ \t]*```[^\n]*$/gm)];
    if (fences.length !== 2 || !["```", "```json"].includes(fences[0]![0].trim()) || fences[1]![0].trim() !== "```") return null;
    const first = fences[0]!, last = fences[1]!;
    if (/[{}]|```/.test(text.slice(0, first.index)) || text.slice(last.index! + last[0].length).trim()) return null;
    try { return renderStructuredAnswer(format, JSON.parse(text.slice(first.index! + first[0].length, last.index))); } catch { return null; }
  }
  const lines = text.split(/\r?\n/);
  let verdict: string | undefined, verdictLine = -1, findingsLine = -1, fenced = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (/^(?:\*\*)?VERDICT:/.test(line)) {
      const match = /^(?:VERDICT:\s*(APPROVED|CHANGES_REQUESTED)|\*\*VERDICT:\s*(APPROVED|CHANGES_REQUESTED)\*\*)$/.exec(line);
      if (fenced || verdict !== undefined || !match) return null;
      verdict = match[1] ?? match[2]; verdictLine = index;
    }
    if (/^(?:\*\*)?FINDINGS:/.test(line)) {
      if (fenced || !/^(?:FINDINGS:|\*\*FINDINGS:\*\*)$/.test(line)) return null;
      // Analysis may have its own findings heading before the one final verdict.
      if (verdict === undefined) continue;
      if (findingsLine !== -1) return null;
      findingsLine = index;
    }
  }
  if (fenced || verdict === undefined || findingsLine <= verdictLine) return null;
  const findings = lines.slice(findingsLine + 1).join("\n").trim();
  return renderStructuredAnswer(format, { verdict, findings: findings ? [findings] : [] });
}
