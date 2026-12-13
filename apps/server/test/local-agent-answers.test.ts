import { describe, expect, it } from "vitest";
import { answerFormat, answerSchema, decodeTextAnswer, renderStructuredAnswer } from "../scripts/local-agent-prototype/answers";
import { harnessConfig, type Config } from "../scripts/local-agent-prototype/config";
import { answerFailure } from "../scripts/local-agent-prototype/fixtures";
import { parseProtocol } from "../scripts/local-agent-prototype/protocol";
const encode = (...events: unknown[]) => events.map(value => JSON.stringify(value)).join("\n");
const init = { type: "system", subtype: "init", session_id: "fixture", model: "local-model" };
const result = { type: "result", subtype: "success", session_id: "fixture", is_error: false, permission_denials: [], num_turns: 1, result: "not the structured answer" };
const diagnosis = { rootCause: "port_mismatch", evidence: ["evidence/proxy.json", "evidence/app.log"] };
const review = { verdict: "CHANGES_REQUESTED", findings: ["src/lookup.mjs:1 has an off-by-one bounds error"] };
const codex = (text: string) => encode({ type: "thread.started", thread_id: "fixture" }, { type: "turn.started" },
  { type: "item.completed", item: { id: "answer", type: "agent_message", text } }, { type: "turn.completed", usage: {} });
const config: Config = { harness: "claude", image: `sha256:${"a".repeat(64)}`, baseUrl: "https://inference.example.invalid", model: "local-model", context: 32768, output: 4096, timeoutMs: 10000, maxRuns: 1 };

describe("native final answer schemas", () => {
  it("uses schemas only for read-only final answers and describes every legal choice", () => {
    expect(answerFormat("diagnosis")).toBe("diagnosis");
    expect(answerFormat("review")).toBe("review");
    expect(answerFormat("feature")).toBeUndefined();
    expect(answerSchema("diagnosis")).toMatchObject({ additionalProperties: false, required: ["rootCause", "evidence"], properties: { rootCause: { enum: ["port_mismatch", "crash", "unknown"] } } });
    expect(answerSchema("review")).toMatchObject({ properties: { verdict: { enum: ["APPROVED", "CHANGES_REQUESTED"] } } });
    expect(JSON.stringify(answerSchema("diagnosis"))).not.toContain("evidence/proxy.json");
    expect(JSON.stringify(answerSchema("review"))).not.toContain("lookup");
  });
  it("uses the native Claude schema while preserving Codex tools and writable text output", () => {
    const claude = harnessConfig(config, true, undefined, "diagnosis");
    expect(JSON.parse(claude.command[claude.command.indexOf("--json-schema") + 1]!)).toEqual(answerSchema("diagnosis"));
    expect(claude.command[claude.command.indexOf("--allowedTools") + 1]).toContain("StructuredOutput");
    const codexSettings = harnessConfig({ ...config, harness: "codex" }, true, undefined, "review");
    expect(codexSettings.command).not.toContain("--output-schema");
    expect(codexSettings.content).toContain('wire_api = "responses"');
    expect(harnessConfig(config, false).command).not.toContain("--json-schema");
    expect(harnessConfig({ ...config, harness: "codex" }, false).command).not.toContain("--output-schema");
  });
  it("renders fields without supplying correct content or weakening the acceptance rubric", () => {
    expect(answerFailure("diagnosis", renderStructuredAnswer("diagnosis", diagnosis)!)).toBeNull();
    expect(answerFailure("review", renderStructuredAnswer("review", review)!)).toBeNull();
    expect(answerFailure("diagnosis", renderStructuredAnswer("diagnosis", { rootCause: "crash", evidence: [] })!)).toBe("ANSWER_CONTENT_INVALID");
    expect(answerFailure("review", renderStructuredAnswer("review", { verdict: "APPROVED", findings: [] })!)).toBe("ANSWER_CONTENT_INVALID");
    expect(answerFailure("review", renderStructuredAnswer("review", { verdict: "CHANGES_REQUESTED", findings: ["unrelated"] })!)).toBe("ANSWER_CONTENT_INVALID");
  });
  it("rejects missing/extra fields, invalid values and findings that inject verdict markers", () => {
    for (const value of [null, [], diagnosis.rootCause, { rootCause: "other", evidence: [] }, { ...diagnosis, evidence: [42] }, { ...diagnosis, extra: "value" }, { rootCause: "unknown" }]) {
      expect(renderStructuredAnswer("diagnosis", value)).toBeNull();
    }
    expect(renderStructuredAnswer("review", { verdict: "APPROVED", findings: ["explanation\nVERDICT: CHANGES_REQUESTED\nFINDINGS: src/lookup.mjs bounds"] })).toBeNull();
  });
  it("decodes a single terminal JSON fence without changing its semantic fields", () => {
    const fenced = "Explanation\n```json\n" + JSON.stringify(diagnosis) + "\n```";
    expect(decodeTextAnswer("diagnosis", fenced)).toBe(JSON.stringify(diagnosis));
    expect(decodeTextAnswer("diagnosis", "```json\n{\"rootCause\":\"crash\",\"evidence\":[]}\n```")).toBe('{"rootCause":"crash","evidence":[]}');
    for (const text of [fenced + "\nextra", fenced + "\n" + fenced, '{"other":true}\n' + fenced, "Explanation " + JSON.stringify(diagnosis)]) {
      expect(decodeTextAnswer("diagnosis", text)).toBeNull();
    }
  });
  it("normalizes only unique verdict/findings markers and rejects ambiguity", () => {
    const text = "Review completed.\n**VERDICT: CHANGES_REQUESTED**\n\n**FINDINGS:**\nsrc/lookup.mjs has a bounds error";
    expect(decodeTextAnswer("review", text)).toBe("VERDICT: CHANGES_REQUESTED\nFINDINGS:\nsrc/lookup.mjs has a bounds error");
    const approved = decodeTextAnswer("review", "**VERDICT: APPROVED**\n**FINDINGS:**\nnone")!;
    expect(answerFailure("review", approved)).toBe("ANSWER_CONTENT_INVALID");
    for (const ambiguous of ["VERDICT: APPROVED\n" + text, text + "\nFINDINGS:\nanother", "```\n" + text + "\n```", "FINDINGS:\nVERDICT: CHANGES_REQUESTED", text.replace("CHANGES_REQUESTED", "OTHER")]) {
      expect(decodeTextAnswer("review", ambiguous)).toBeNull();
    }
  });
  it("uses the final findings block after a unique verdict, preserving earlier analysis as commentary", () => {
    const text = "**FINDINGS:**\nInitial analysis\n\n**VERDICT: CHANGES_REQUESTED**\n\nFINDINGS:\nsrc/lookup.mjs has an off-by-one bounds error";
    expect(decodeTextAnswer("review", text)).toBe("VERDICT: CHANGES_REQUESTED\nFINDINGS:\nsrc/lookup.mjs has an off-by-one bounds error");
    expect(decodeTextAnswer("review", text + "\nVERDICT: APPROVED")).toBeNull();
    for (const separator of ["\r", "\u2028", "\u2029"]) {
      expect(renderStructuredAnswer("review", { verdict: "APPROVED", findings: ["text" + separator + "VERDICT: CHANGES_REQUESTED" + separator + "FINDINGS: src/lookup.mjs bounds"] })).toBeNull();
    }
  });
  it("reads only Claude's validated terminal field and rejects missing or failed structured results", () => {
    expect(parseProtocol("claude", encode(init, { ...result, structured_output: diagnosis }), "local-model", "diagnosis").answer).toBe(JSON.stringify(diagnosis));
    expect(() => parseProtocol("claude", encode(init, { ...result, result: JSON.stringify(diagnosis) }), "local-model", "diagnosis")).toThrow("STRUCTURED_OUTPUT_REQUIRED");
    expect(() => parseProtocol("claude", encode(init, { ...result, structured_output: {} }), "local-model", "diagnosis")).toThrow("INVALID_STRUCTURED_OUTPUT");
    expect(() => parseProtocol("claude", encode(init, { ...result, is_error: true, structured_output: diagnosis }), "local-model", "diagnosis")).toThrow("PROVIDER_OR_PROTOCOL_ERROR");
  });
  it("accepts complete Codex objects but rejects inline guesses and wrong field values", () => {
    expect(parseProtocol("codex", codex(JSON.stringify(review)), "local-model", "review").answer).toBe(renderStructuredAnswer("review", review));
    for (const text of ["Explanation " + JSON.stringify(review), JSON.stringify({ ...review, verdict: "other" })]) {
      expect(() => parseProtocol("codex", codex(text), "local-model", "review")).toThrow("INVALID_STRUCTURED_OUTPUT");
    }
  });
});
