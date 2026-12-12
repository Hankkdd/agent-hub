export class LocalPrototypeError extends Error {
  constructor(readonly code: string) { super(code); }
}
export const VERSIONS = { opencode: "1.2.27", codex: "0.162.1" } as const;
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
  if (harness !== "opencode" && harness !== "codex") throw new LocalPrototypeError("HARNESS_REQUIRED");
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
    maxRuns: integer("AGENT_HUB_LOCAL_MAX_RUNS", 5, 1, 20) };
}

/** Fresh isolated homes and an explicit provider prevent cloud-login fallback. */
export function harnessConfig(config: Config, readOnly: boolean, mcp?: { url: string }): { file: string; content: string; command: string[]; env: string[] } {
  if (config.harness === "codex") {
    const q = JSON.stringify;
    return { file: "config.toml", content: [
      `model = ${q(config.model)}`, 'model_provider = "local_prototype"',
      'approval_policy = "never"', 'sandbox_mode = "danger-full-access"',
      '[model_providers.local_prototype]', 'name = "Local prototype"',
      `base_url = ${q(config.baseUrl)}`, 'wire_api = "responses"', 'requires_openai_auth = false',
      ...(config.apiKey ? ['env_key = "LOCAL_PROTOTYPE_API_KEY"'] : []),
      'request_max_retries = 0', 'stream_max_retries = 0',
      `stream_idle_timeout_ms = ${config.timeoutMs}`, '',
      ...(mcp ? ['[mcp_servers.agenthub]', `url = ${q(mcp.url)}`, 'bearer_token_env_var = "LOCAL_PROTOTYPE_MCP_TOKEN"', 'enabled_tools = ["list_findings"]'] : []),
    ].join("\n"), command: ["codex", "exec", "--json", "--skip-git-repo-check", "-"],
    env: ["CODEX_HOME=/home/prototype", "OTEL_SDK_DISABLED=true"] };
  }
  return { file: "opencode.json", content: JSON.stringify({
    $schema: "https://opencode.ai/config.json", enabled_providers: ["local_prototype"],
    model: `local_prototype/${config.model}`, small_model: `local_prototype/${config.model}`,
    share: "disabled", autoupdate: false, snapshot: false, plugin: [], formatter: false, lsp: false,
    provider: { local_prototype: { npm: "@ai-sdk/openai-compatible", name: "Local prototype",
      options: { baseURL: config.baseUrl, ...(config.apiKey ? { apiKey: "{env:LOCAL_PROTOTYPE_API_KEY}" } : {}), timeout: config.timeoutMs },
      models: { [config.model]: { name: config.model, limit: { context: config.context, output: config.output } } } } },
    ...(mcp ? { mcp: { agenthub: { type: "remote", url: mcp.url, headers: { Authorization: "Bearer {env:LOCAL_PROTOTYPE_MCP_TOKEN}" } } } } : {}),
    permission: { "*": "deny", ...(mcp ? { agenthub_list_findings: "allow" } : {}), read: "allow", glob: "allow", grep: "allow", list: "allow",
      ...(readOnly ? {} : { edit: "allow", bash: "allow" }) },
    agent: { prototype: { mode: "primary", steps: 16, prompt: "Complete the synthetic fixture only. Never commit, push, use the network, or modify Git metadata." } },
    default_agent: "prototype",
  }), command: ["opencode", "run", "--format", "json", "--agent", "prototype"],
  env: ["OPENCODE_CONFIG=/home/prototype/opencode.json", "OPENCODE_DISABLE_PROJECT_CONFIG=true",
    "OPENCODE_DISABLE_AUTOUPDATE=true", "OPENCODE_DISABLE_MODELS_FETCH=true", "OPENCODE_DISABLE_DEFAULT_PLUGINS=true",
    "OPENCODE_DISABLE_LSP_DOWNLOAD=true", "OTEL_SDK_DISABLED=true"] };
}
