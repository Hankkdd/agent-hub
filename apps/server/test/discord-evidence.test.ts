import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Diagnostics } from "../src/core/diagnostics";

let dir: string, repo: string;
const send = vi.fn<typeof fetch>();
const message = { id: "123", channel_id: "456", timestamp: "2026-01-01T00:00:00Z", content: "A notification", embeds: [{ title: "Listing", url: "https://example.invalid/posts/42" }] };
const config = { kind: "discord", credential: "fixture", channels: ["456"], description: "Actual delivered notifications", evidence: "Destination content", limitations: "No mobile behavior verification", guidance: "Compare the embed URL with the stored listing" };
function configure(value: unknown = config) { fs.writeFileSync(path.join(dir, "repos.json"), JSON.stringify({ [repo]: { diagnostics: { notifications: value } } })); }
const read = (params = { channelId: "456", messageId: "123" } as Record<string, string>, signal = new AbortController().signal) => new Diagnostics(dir, repo, "fixture", { fetch: send }).run({ name: "notifications", params }, signal);
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-evidence-")); repo = path.join(dir, "repo"); fs.mkdirSync(repo); fs.mkdirSync(path.join(dir, "discord"));
  fs.writeFileSync(path.join(dir, "token"), "fixture-hub-token"); fs.writeFileSync(path.join(dir, "discord/fixture.json"), JSON.stringify({ botToken: "fixture-bot-token" }));
  configure(); send.mockReset().mockImplementation(async () => Response.json(message)); vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it("discovers evidence boundaries without exposing credentials and reads only a fixed Discord API message", async () => {
  const list = new Diagnostics(dir, repo, "fixture").list();
  expect(list[0]).toMatchObject({ kind: "discord", evidence: config.evidence, limitations: config.limitations, guidance: config.guidance, channels: ["456"] });
  expect(JSON.stringify(list)).not.toContain("fixture-bot-token");
  const result = await read({ messageUrl: "https://discord.com/channels/789/456/123" });
  expect(send).toHaveBeenCalledExactlyOnceWith("https://discord.com/api/v10/channels/456/messages/123", expect.objectContaining({ method: "GET", redirect: "manual", headers: { Authorization: "Bot fixture-bot-token" } }));
  expect(result).toMatchObject({ exitCode: 0, timedOut: false, truncated: false, collectedAt: expect.any(String), durationMs: expect.any(Number) });
  expect(JSON.parse(result.output)).toMatchObject({ evidence: "observed_discord_message", content: message.content, embeds: [{ url: message.embeds[0]!.url }] });
});

it.each<Record<string, string>>([
  { channelId: "999", messageId: "123" }, { channelId: "456/../999", messageId: "123" },
  { messageUrl: "https://example.invalid/channels/789/456/123" }, { messageUrl: "https://discord.com@evil.invalid/channels/789/456/123" },
  { messageUrl: "https://discord.com/channels/789/456/123?token=secret" },
  { messageUrl: "https://discord.com/channels/789/456/123", channelId: "456" },
])("denies invalid scope before any request: %j", async params => {
  await expect(read(params)).rejects.toThrow(); expect(send).not.toHaveBeenCalled();
});

it.each([403, 404, 429, 302, 500])("reports HTTP %i as unavailable evidence, without leaking the response body or retrying", async status => {
  send.mockResolvedValue(new Response("fixture-bot-token fixture-hub-token", { status }));
  const result = await read(); expect(result.exitCode).toBe(1); expect(result.output).not.toContain("fixture-"); expect(send).toHaveBeenCalledTimes(1);
});

it("redacts returned credentials, identifies truncation and rejects mismatched message identities", async () => {
  send.mockResolvedValue(Response.json({ ...message, content: "fixture-bot-token fixture-hub-token" }));
  expect((await read()).output).not.toContain("fixture-");
  send.mockResolvedValue(Response.json({ ...message, content: "x".repeat(40000) }));
  expect(await read()).toMatchObject({ exitCode: 0, truncated: true });
  send.mockResolvedValue(Response.json({ ...message, id: "999" }));
  expect(await read()).toMatchObject({ exitCode: 1, output: expect.stringContaining("not verified") });
  send.mockResolvedValue(new Response("x".repeat(128001)));
  expect(await read()).toMatchObject({ exitCode: 1, truncated: true });
});

it("fails closed for missing credentials and preserves cancellation", async () => {
  const ac = new AbortController(); ac.abort(); await expect(read(undefined, ac.signal)).rejects.toThrow(/turn has ended/);
  expect(send).not.toHaveBeenCalled();
  fs.unlinkSync(path.join(dir, "discord/fixture.json")); await expect(read()).rejects.toThrow(/credential profile/);
  expect(send).not.toHaveBeenCalled();
});

it("times out a read without retrying", async () => {
  configure({ ...config, timeoutSeconds: 1 });
  send.mockImplementation(async (_url, options) => new Promise((_resolve, reject) => {
    options!.signal!.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
  }));
  expect(await read()).toMatchObject({ exitCode: 1, timedOut: true }); expect(send).toHaveBeenCalledTimes(1);
});

it.each([{ ...config, credential: "../outside" }, { ...config, channels: ["456/123"] }, { ...config, guidance: "x".repeat(2001) }, { ...config, limitations: "two\nlines" }])("rejects invalid operator metadata: %j", value => {
  configure(value); expect(() => new Diagnostics(dir, repo, "fixture").list()).toThrow();
});
