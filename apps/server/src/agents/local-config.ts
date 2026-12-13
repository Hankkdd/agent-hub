import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ModelChoice } from "@agent-hub/shared";
import { validateHome } from "../terminal-login/login";

export interface LocalClaudeConfig {
  dataDir: string; home: string; turns: string; owner: string; baseUrl: string;
  models: ModelChoice[]; defaultModel: string; apiKey?: string;
  concurrency: number; timeoutMs: number; maxOutputTokens: number; contextWindow: number;
}
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
/** No configuration is read or advertised until the operator explicitly enables this provider. */
export function localClaudeConfig(dataDir: string, env: NodeJS.ProcessEnv = process.env): LocalClaudeConfig | undefined {
  if (env.AGENT_HUB_LOCAL_ENABLED !== "1") return undefined;
  const fail = (field: string): never => { throw new Error(`Invalid local provider setting: ${field}`); };
  let url: URL;
  try { url = new URL(env.AGENT_HUB_LOCAL_BASE_URL ?? ""); } catch { return fail("AGENT_HUB_LOCAL_BASE_URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail("AGENT_HUB_LOCAL_BASE_URL");
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") || "/";
  const baseUrl = url.href.replace(/\/$/, "");
  const selected = env.AGENT_HUB_LOCAL_MODEL?.trim() ?? "";
  const ids = [...new Set((env.AGENT_HUB_LOCAL_MODELS ?? selected).split(",").map(id => id.trim()).filter(Boolean))];
  if (!ids.length || ids.length > 32 || ids.some(id => !modelId.test(id)) || (selected && !ids.includes(selected))) fail("AGENT_HUB_LOCAL_MODELS / AGENT_HUB_LOCAL_MODEL");
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) fail(name);
    return value;
  };
  const apiKey = env.AGENT_HUB_LOCAL_API_KEY || undefined;
  if (apiKey && (apiKey.length > 8192 || /[\r\n\0]/.test(apiKey))) fail("AGENT_HUB_LOCAL_API_KEY");
  const contextWindow = integer("AGENT_HUB_LOCAL_CONTEXT", 32768, 1024, 1048576);
  const maxOutputTokens = integer("AGENT_HUB_LOCAL_OUTPUT", 4096, 128, 32768);
  if (maxOutputTokens >= contextWindow) fail("output must be smaller than context");
  fs.mkdirSync(dataDir, { recursive: true });
  const canonicalData = fs.realpathSync(dataDir);
  const owner = createHash("sha256").update(canonicalData).digest("hex").slice(0, 24);
  const profile = createHash("sha256").update(baseUrl).digest("hex").slice(0, 24);
  const root = `local-claude/${profile}`;
  const directory = (name: string) => {
    const relative = `${root}/${name}`;
    const home = validateHome(canonicalData, path.resolve(canonicalData, relative), true, relative);
    const stat = fs.lstatSync(home);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) fail("private local storage permissions");
    return home;
  };
  return { dataDir: canonicalData, home: directory("home"), turns: directory("turns"), owner, baseUrl, apiKey,
    models: ids.map(id => ({ id, label: id })), defaultModel: selected || ids[0]!,
    concurrency: integer("AGENT_HUB_LOCAL_CONCURRENCY", 1, 1, 4),
    timeoutMs: integer("AGENT_HUB_LOCAL_TIMEOUT_MS", 600000, 1000, 3600000),
    maxOutputTokens, contextWindow };
}
export function validateLocalStorage(config: LocalClaudeConfig): void {
  const profile = createHash("sha256").update(config.baseUrl).digest("hex").slice(0, 24);
  for (const [name, directory] of [["home", config.home], ["turns", config.turns]] as const) {
    validateHome(config.dataDir, directory, false, `local-claude/${profile}/${name}`);
    const stat = fs.lstatSync(directory);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Local provider storage must be private");
  }
}
export function localRedactor(secrets: (string | undefined)[]): (text: string) => string {
  const values = [...new Set(secrets.filter((value): value is string => !!value).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  return text => values.reduce((result, value) => result.replaceAll(value, "[REDACTED]"), text);
}
