import { answerSchema, type AnswerFormat } from "./answers";
export class LocalPrototypeError extends Error {
  constructor(readonly code: string) { super(code); }
}
export const VERSIONS = { opencode: "1.2.27", codex: "0.162.1", claude: "2.1.296" } as const;
export type Harness = keyof typeof VERSIONS;
export interface Config {
  harness: Harness;
  image: string;
  baseUrl: string;
  model: string;
  context: number;
  output: number;
  timeoutMs: number;
  maxRuns: number;
  apiKey?: string;
}
export function readConfig(env: NodeJS.ProcessEnv): Config {
  const harness = env.AGENT_HUB_LOCAL_HARNESS;
  const image = env.AGENT_HUB_LOCAL_IMAGE ?? "";
  const baseUrl = env.AGENT_HUB_LOCAL_BASE_URL ?? "";
  const model = env.AGENT_HUB_LOCAL_MODEL ?? "";
  if (harness !== "opencode" && harness !== "codex" && harness !== "claude") throw new LocalPrototypeError("HARNESS_REQUIRED");
  if (!/^(?:sha256:[a-f0-9]{64}|[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64})$/.test(image)) throw new LocalPrototypeError("IMMUTABLE_IMAGE_REQUIRED");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new LocalPrototypeError("ENDPOINT_REQUIRED"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new LocalPrototypeError("INVALID_ENDPOINT");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(model)) throw new LocalPrototypeError("INVALID_MODEL");
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new LocalPrototypeError("INVALID_LIMIT");
    return value;
  };
  const apiKey = env.AGENT_HUB_LOCAL_API_KEY;
  if (apiKey && (apiKey.length > 8192 || /[\r\n\0]/.test(apiKey))) throw new LocalPrototypeError("INVALID_KEY");
  const context = integer("AGENT_HUB_LOCAL_CONTEXT", 32768, 1024, 1048576);
  const output = integer("AGENT_HUB_LOCAL_OUTPUT", 4096, 128, 131072);
  if (output >= context) throw new LocalPrototypeError("INVALID_LIMIT");
  return { harness, image, baseUrl, model, context, output, apiKey,
    timeoutMs: integer("AGENT_HUB_LOCAL_TIMEOUT_MS", 120000, 1000, 600000),
    maxRuns: integer("AGENT_HUB_LOCAL_MAX_RUNS", 5, 1, 50) };
}

export function apiProtocol(harness: Harness): "anthropic_messages" | "openai_responses" | "openai_chat_completions" {
  return harness === "claude" ? "anthropic_messages" : harness === "codex" ? "openai_responses" : "openai_chat_completions";
}

/** Accept one common service root or /v1 base for Qwen's different client protocols. */
export function apiBase(config: Pick<Config, "harness" | "baseUrl">): string {
  const url = new URL(config.baseUrl);
  const root = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  url.pathname = config.harness === "claude" ? root || "/" : `${root}/v1`;
  return url.href.replace(/\/$/, "");
}
export function verifyVersion(harness: Harness, stdout: string): void {
  const expected = VERSIONS[harness];
  const value = stdout.trim();
  if (value !== expected && value !== (harness === "claude" ? `${expected} (Claude Code)` : harness === "codex" ? `codex-cli ${expected}` : expected))
    throw new LocalPrototypeError("VERSION_MISMATCH");
}
// Put the output contract above task text so native presentation defaults do not add Markdown.
export const OUTPUT_FORMAT_INSTRUCTIONS = [
  "When a native output schema is configured, use that schema for the final answer instead of prose. Otherwise follow the task's final-answer format exactly; formatting requirements override conversational presentation defaults.",
  "When the task requests only JSON, your entire final answer must be one bare JSON value. Do not add Markdown fences, explanations, headings, or introductory or trailing text.",
  "When the task requests VERDICT and FINDINGS, write plain lines beginning with VERDICT: and FINDINGS:. Never bold, backtick, or fence these markers. Keep the verdict alone on its line and put explanations under FINDINGS:.",
].join(" ");
const PROTOTYPE_INSTRUCTIONS = "Complete the synthetic coding fixture using the available tools. Work only in the current directory. Never commit, push, use the network, or delegate to other agents. " + OUTPUT_FORMAT_INSTRUCTIONS;
export interface HarnessSettings { file: string; content: string; command: string[]; env: string[]; files?: Record<string, string> }
/** Fresh isolated homes and an explicit provider prevent cloud-login fallback. */
export function harnessConfig(config: Config, readOnly: boolean, mcp?: { url: string }, format?: AnswerFormat): HarnessSettings {
  const baseUrl = apiBase(config);
  const schema = format ? JSON.stringify(answerSchema(format)) : undefined;
  if (config.harness === "claude") {
    const tools = readOnly ? ["Read", "Glob", "Grep"] : ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];
    const settingsEnv = { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: config.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: config.model, ANTHROPIC_DEFAULT_SONNET_MODEL: config.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: config.model, ANTHROPIC_SMALL_FAST_MODEL: config.model,
      CLAUDE_CODE_SUBAGENT_MODEL: config.model, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(config.output) };
    return { file: "settings.json", content: JSON.stringify({ disableAllHooks: true, env: settingsEnv }),
      files: { "prototype-mcp.json": JSON.stringify({ mcpServers: mcp ? { agenthub: { type: "http", url: mcp.url,
        headers: { Authorization: "Bearer ${LOCAL_PROTOTYPE_MCP_TOKEN}" } } } : {} }) },
      command: ["claude", "--print", "--output-format", "stream-json", "--verbose", "--model", config.model,
        "--setting-sources", "", "--settings", "/home/prototype/settings.json", "--strict-mcp-config",
        "--mcp-config", "/home/prototype/prototype-mcp.json", "--disable-slash-commands", "--no-session-persistence",
        ...(schema ? ["--json-schema", schema] : []),
        "--max-turns", "16", "--permission-mode", "dontAsk", "--tools", tools.join(","),
        "--allowedTools", [...tools, ...(schema ? ["StructuredOutput"] : []), ...(mcp ? ["mcp__agenthub__list_findings"] : [])].join(","),
        "--disallowedTools", "mcp__agenthub__record_finding",
        "--system-prompt", PROTOTYPE_INSTRUCTIONS],
      env: ["CLAUDE_CONFIG_DIR=/home/prototype/.claude", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
        "DISABLE_AUTOUPDATER=1", "DISABLE_TELEMETRY=1", "DISABLE_ERROR_REPORTING=1", "DISABLE_NON_ESSENTIAL_MODEL_CALLS=1",
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", "CLAUDE_CODE_SIMPLE=1", "ANTHROPIC_API_KEY=", "OTEL_SDK_DISABLED=true",
        ...Object.entries(settingsEnv).map(([key, value]) => `${key}=${value}`)] };
  }
  if (config.harness === "codex") {
    const q = JSON.stringify;
    return { file: "config.toml", content: [
      `model = ${q(config.model)}`, 'model_provider = "local_prototype"',
      `developer_instructions = ${q(PROTOTYPE_INSTRUCTIONS)}`,
      'approval_policy = "never"', 'sandbox_mode = "danger-full-access"', 'web_search = "disabled"',
      '[features]', 'multi_agent = false', 'goals = false',
      '[model_providers.local_prototype]', 'name = "Local prototype"',
      `base_url = ${q(baseUrl)}`, 'wire_api = "responses"', 'requires_openai_auth = false',
      ...(config.apiKey ? ['env_key = "LOCAL_PROTOTYPE_API_KEY"'] : []),
      'request_max_retries = 0', 'stream_max_retries = 0',
      `stream_idle_timeout_ms = ${config.timeoutMs}`, '',
      ...(mcp ? ['[mcp_servers.agenthub]', `url = ${q(mcp.url)}`, 'bearer_token_env_var = "LOCAL_PROTOTYPE_MCP_TOKEN"', 'enabled_tools = ["list_findings"]'] : []),
    // This local Responses/schema combination skipped tools in live checks. Preserve the tool loop
    // and decode a bounded final text envelope instead of forcing schema decoding on every request.
    ].join("\n"), command: ["codex", "exec", "--json", "--skip-git-repo-check", "-"],
    env: ["CODEX_HOME=/home/prototype", "OTEL_SDK_DISABLED=true"] };
  }
  return { file: "opencode.json", content: JSON.stringify({
    $schema: "https://opencode.ai/config.json", enabled_providers: ["local_prototype"],
    model: `local_prototype/${config.model}`, small_model: `local_prototype/${config.model}`,
    share: "disabled", autoupdate: false, snapshot: false, plugin: [], formatter: false, lsp: false,
    provider: { local_prototype: { npm: "@ai-sdk/openai-compatible", name: "Local prototype",
      options: { baseURL: baseUrl, ...(config.apiKey ? { apiKey: "{env:LOCAL_PROTOTYPE_API_KEY}" } : {}), timeout: config.timeoutMs },
      models: { [config.model]: { name: config.model, limit: { context: config.context, output: config.output } } } } },
    ...(mcp ? { mcp: { agenthub: { type: "remote", url: mcp.url, headers: { Authorization: "Bearer {env:LOCAL_PROTOTYPE_MCP_TOKEN}" } } } } : {}),
    permission: { "*": "deny", ...(mcp ? { agenthub_list_findings: "allow" } : {}), read: "allow", glob: "allow", grep: "allow", list: "allow",
      ...(readOnly ? {} : { edit: "allow", bash: "allow" }) },
    agent: { prototype: { mode: "primary", steps: 16, prompt: PROTOTYPE_INSTRUCTIONS } },
    default_agent: "prototype",
  }), command: ["opencode", "run", "--format", "json", "--agent", "prototype"],
  env: ["OPENCODE_CONFIG=/home/prototype/opencode.json", "OPENCODE_DISABLE_PROJECT_CONFIG=true",
    "OPENCODE_DISABLE_AUTOUPDATE=true", "OPENCODE_DISABLE_MODELS_FETCH=true", "OPENCODE_DISABLE_DEFAULT_PLUGINS=true",
    "OPENCODE_DISABLE_LSP_DOWNLOAD=true", "OTEL_SDK_DISABLED=true"] };
}
