import fs from "node:fs/promises";
import path from "node:path";
import type { Diagnostic } from "@agent-hub/shared";
import type { DiagnosticResult } from "./diagnostics";
import { redactSecrets } from "./redact";

const snowflake = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,20}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Only explicit message reads, on a fixed API origin and an operator-owned channel allowlist. */
export async function readDiscordMessage(dataDir: string, diagnostic: Extract<Diagnostic, { kind: "discord" }>,
  params: Record<string, string>, signal: AbortSignal, send: typeof fetch = fetch): Promise<DiagnosticResult> {
  let channelId = params.channelId, messageId = params.messageId;
  if (params.messageUrl !== undefined) {
    if (Object.keys(params).length !== 1 || typeof params.messageUrl !== "string" || params.messageUrl.length > 300) throw new Error("Pass only messageUrl or channelId and messageId");
    const match = /^https:\/\/discord\.com\/channels\/[0-9]{1,20}\/([0-9]{1,20})\/([0-9]{1,20})$/.exec(params.messageUrl);
    if (!match) throw new Error("Expected a Discord server message URL");
    [, channelId, messageId] = match;
  } else if (Object.keys(params).length !== 2 || Object.keys(params).some(k => !["channelId", "messageId"].includes(k))) {
    throw new Error("Pass only messageUrl or channelId and messageId");
  }
  if (!snowflake(channelId) || !snowflake(messageId)) throw new Error("Invalid Discord message identity");
  if (!diagnostic.channels.includes(channelId)) throw new Error("Discord channel is not allowed for this repository");
  if (signal.aborted) throw new Error("This turn has ended");
  let botToken: string, hubToken: string;
  try {
    const filename = path.join(dataDir, "discord", `${diagnostic.credential}.json`);
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.size > 8192) throw new Error("Invalid credential file");
    const value: unknown = JSON.parse(await fs.readFile(filename, "utf8"));
    if (!object(value) || typeof value.botToken !== "string" || !value.botToken.trim() || /\s/.test(value.botToken) || value.botToken.length > 1000) throw new Error("Invalid credential");
    botToken = value.botToken;
    hubToken = await fs.readFile(path.join(dataDir, "token"), "utf8");
    if (!hubToken.trim()) throw new Error("Missing redaction token");
  } catch { throw new Error("Discord evidence unavailable: configure the host credential profile and Hub token redaction"); }
  const started = Date.now();
  const timeout = AbortSignal.timeout((diagnostic.timeoutSeconds ?? 30) * 1000);
  const combined = AbortSignal.any([signal, timeout]);
  let output = "", exitCode = 1, truncated = false;
  try {
    const response = await send(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`, {
      method: "GET", headers: { Authorization: `Bot ${botToken}` }, signal: combined, redirect: "manual",
    });
    if (!response.ok) {
      await response.body?.cancel();
      output = response.status === 403 ? "Discord denied access; check channel visibility, message history and content permissions."
        : response.status === 404 ? "Discord message or channel is missing or inaccessible; this does not prove that delivery never happened."
        : response.status === 429 ? "Discord rate limit reached; retry this read later. No automatic retries were sent."
        : `Discord read failed (HTTP ${response.status}); destination content was not verified.`;
    } else {
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing response body");
      const decoder = new TextDecoder();
      let json = "", bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 128_000) { truncated = true; throw new Error("Response too large"); }
          json += decoder.decode(part.value, { stream: true });
        }
        json += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      const message: unknown = JSON.parse(json);
      if (!object(message) || message.id !== messageId || message.channel_id !== channelId || typeof message.content !== "string" || typeof message.timestamp !== "string" || !Array.isArray(message.embeds)) throw new Error("Invalid message");
      const embeds = message.embeds.slice(0, 10).map(raw => {
        if (!object(raw)) throw new Error("Invalid embed");
        return { title: raw.title, description: raw.description, url: raw.url, fields: raw.fields, image: raw.image, thumbnail: raw.thumbnail, footer: raw.footer };
      });
      output = JSON.stringify({ evidence: "observed_discord_message", channelId, messageId,
        timestamp: message.timestamp, editedTimestamp: message.edited_timestamp, content: message.content, embeds,
        attachments: Array.isArray(message.attachments) ? message.attachments.slice(0, 10).map(a => object(a) ? { filename: a.filename, url: a.url } : null) : [],
        limitations: "A message read verifies destination content at collection time. Empty content can reflect missing message-content access. It does not verify mobile link behavior or the application's source-to-message association." });
      exitCode = 0;
    }
  } catch {
    output = truncated ? "Discord response exceeded 128,000 bytes; message content was not verified."
      : combined.aborted ? "Discord read was cancelled or timed out; message content was not verified."
      : "Discord returned an unreadable response or the request failed; message content was not verified.";
  }
  output = redactSecrets(output.split(botToken).join("[redacted]"), hubToken);
  if (output.length > 32_000) { output = output.slice(0, 31_900) + "\n[truncated: destination message evidence is incomplete]"; truncated = true; }
  const result = { exitCode, timedOut: timeout.aborted, output, collectedAt: new Date().toISOString(), durationMs: Date.now() - started, truncated };
  console.info(JSON.stringify({ diagnostic: "discord", channelId, messageId, exitCode, durationMs: result.durationMs }));
  return result;
}
