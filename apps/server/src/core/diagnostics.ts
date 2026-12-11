import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { paramPattern } from "./diagnostic-settings";
import { readRepoSettings } from "./repo-settings";
import { redactSecrets } from "./redact";
import { readDiscordMessage } from "./discord-evidence";

export interface DiagnosticInput { name: string; params?: Record<string, string>; sql?: string }
export interface DiagnosticResult { exitCode: number | null; timedOut: boolean; output: string; collectedAt: string; durationMs: number; truncated: boolean }

/** The repository is bound by Hub, never supplied by an agent. Settings remain operator-owned and live. */
export class Diagnostics {
  constructor(private readonly dataDir: string, private readonly repository: string, private readonly taskId: string,
    private readonly options: { fetch?: typeof fetch } = {}) {}

  private settings() { return readRepoSettings(this.dataDir, this.repository)?.diagnostics ?? {}; }

  list() {
    return Object.entries(this.settings()).map(([name, d]) => ({ name, kind: d.kind ?? "command", description: d.description,
      ...(d.evidence ? { evidence: d.evidence } : {}), ...(d.limitations ? { limitations: d.limitations } : {}), ...(d.guidance ? { guidance: d.guidance } : {}),
      ...(d.kind === "discord" ? { channels: d.channels, params: ["messageUrl", "channelId + messageId"] } :
        d.kind !== "postgres" ? { params: Object.entries(d.params ?? {}).map(([name, p]) => ({ name, ...p })) } : {}) }));
  }

  async run(input: DiagnosticInput, signal: AbortSignal): Promise<DiagnosticResult> {
    if (signal.aborted) throw new Error("This turn has ended");
    const settings = this.settings();
    const d = Object.hasOwn(settings, input.name) ? settings[input.name] : undefined;
    if (!d) throw new Error(`Unknown diagnostic: ${input.name}`);
    if (d.kind === "discord") {
      if (input.sql !== undefined) throw new Error("sql is not allowed for Discord diagnostics");
      return readDiscordMessage(this.dataDir, d, input.params ?? {}, signal, this.options.fetch);
    }
    const timeout = (d.timeoutSeconds ?? 30) * 1000;
    let argv: string[];
    const params: Record<string, string> = Object.create(null);
    if (d.kind === "postgres") {
      if (input.params !== undefined) throw new Error("params is not allowed for postgres diagnostics");
      if (typeof input.sql !== "string" || input.sql.length < 1 || input.sql.length > 20_000 || input.sql.includes("\0")) throw new Error("sql is required and must contain 1-20,000 characters without NUL");
      if (/^\s*\\/.test(input.sql)) throw new Error("psql meta-commands are not allowed; pass a single SELECT statement");
      argv = ["docker", "exec", "-e", `PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=${timeout}`, d.container,
        "psql", "-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-U", d.user, "-d", d.database, "-c", input.sql];
    } else {
      if (input.sql !== undefined) throw new Error("sql is not allowed for command diagnostics");
      for (const name of Object.keys(input.params ?? {})) if (!Object.hasOwn(d.params ?? {}, name)) throw new Error(`Undeclared param: ${name}`);
      for (const [name, p] of Object.entries(d.params ?? {})) {
        const value = input.params && Object.hasOwn(input.params, name) ? input.params[name] : p.default;
        if (value === undefined) throw new Error(`Missing required param: ${name}`);
        if (typeof value !== "string" || value.length > 200 || /[\0\r\n]/.test(value) || !paramPattern(p.pattern).test(value)) throw new Error(`Invalid value for param: ${name}`);
        params[name] = value;
      }
      argv = d.argv.map((arg) => arg.replace(/\{([^{}]+)\}/g, (_, name: string) => params[name]!));
    }
    // Do not run anything unless output can be redacted, including when the token file is absent.
    let token: string;
    try { token = await fs.readFile(path.join(this.dataDir, "token"), "utf8"); if (!token.trim()) throw new Error("Empty token"); }
    catch { throw new Error("Diagnostic unavailable: token redaction could not be loaded"); }
    if (signal.aborted) throw new Error("This turn has ended");
    const env = Object.fromEntries(["PATH", "HOME", "LANG"].flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
    const started = Date.now();
    const result = await new Promise<DiagnosticResult>((resolve) => {
      // Drain both streams, retaining enough extra text to redact secrets across the output boundary.
      const limit = 64_000 + token.length;
      let stdout = "", stderr = "", clipped = false, timedOut = false;
      // execFile does not forward detached, so use spawn to create a killable process group.
      const child = spawn(argv[0]!, argv.slice(1), { cwd: this.repository, env, detached: true });
      let settled = false, killing = false;
      let backstop: ReturnType<typeof setTimeout> | undefined;
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(backstop);
        signal.removeEventListener("abort", kill);
        child.removeListener("close", finish);
        const output = redactSecrets(`stdout:\n${stdout}\nstderr:\n${stderr}`, token);
        const marker = "\n[truncated: diagnostic output exceeded 32,000 characters]";
        const truncated = clipped || output.length > 32_000;
        resolve({ exitCode, timedOut, collectedAt: new Date().toISOString(), durationMs: Date.now() - started, truncated,
          output: truncated ? output.slice(0, 32_000 - marker.length) + marker : output });
      };
      const kill = () => {
        if (settled || killing) return;
        killing = true;
        clearTimeout(timer);
        // A descendant may keep the pipes open even after the group leader has exited.
        backstop = setTimeout(() => {
          finish(child.exitCode);
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, 2000);
        try { if (child.pid) process.kill(-child.pid, "SIGKILL"); }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") stderr += err instanceof Error ? err.message : String(err);
        }
      };
      const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { if (stdout.length + chunk.length > limit) clipped = true; stdout = (stdout + chunk).slice(0, limit); });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length + chunk.length > limit) clipped = true; stderr = (stderr + chunk).slice(0, limit); });
      child.on("error", (err) => { stderr += err.message; });
      child.once("close", finish);
      signal.addEventListener("abort", kill, { once: true });
      if (signal.aborted) kill();
    });
    console.info(redactSecrets(JSON.stringify({ taskId: this.taskId, repository: this.repository, diagnostic: input.name,
      ...(d.kind === "postgres" ? { sql: input.sql!.slice(0, 200) } : { params }), exitCode: result.exitCode, durationMs: Date.now() - started }), token));
    return result;
  }
}
