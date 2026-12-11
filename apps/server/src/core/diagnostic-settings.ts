import type { Diagnostic } from "@agent-hub/shared";

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const line = (value: unknown, max: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= max && !/[\0\r\n\u2028\u2029]/.test(value);

export function paramPattern(pattern: string): RegExp { return new RegExp(`^(?:${pattern})$`); }

export function validateDiagnostics(repository: string, value: unknown): asserts value is Record<string, Diagnostic> {
  const fail = (name: string, reason: string): never => { throw new Error(`${repository}: diagnostic ${name}: ${reason}`); };
  if (!object(value)) fail("<diagnostics>", "expected an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 20) fail(entries[20]![0], "at most 20 diagnostics are allowed");
  for (const [name, raw] of entries) {
    const bad = (reason: string): never => fail(name, reason);
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) bad("invalid name");
    if (!object(raw)) bad("expected an object");
    const d = raw as Record<string, unknown>;
    if (!line(d.description, 300)) bad("description must be a single-line string of 1-300 characters");
    if (d.timeoutSeconds !== undefined && (!Number.isInteger(d.timeoutSeconds) || (d.timeoutSeconds as number) < 1 || (d.timeoutSeconds as number) > 120)) bad("timeoutSeconds must be an integer from 1 to 120");
    const kind = d.kind ?? "command";
    if (d.kind !== undefined && !["command", "postgres", "discord"].includes(d.kind as string)) bad("kind must be command, postgres or discord");
    const common = ["kind", "description", "timeoutSeconds", "evidence", "limitations", "guidance"];
    const allowed = [...common, ...(kind === "postgres" ? ["container", "database", "user"] : kind === "discord" ? ["credential", "channels"] : ["argv", "params"])];
    for (const key of Object.keys(d)) if (!allowed.includes(key)) bad(`unknown key ${key}`);
    for (const key of ["evidence", "limitations", "guidance"]) if (d[key] !== undefined && !line(d[key], 2000)) bad(`${key} must be a single line of 1-2000 characters`);
    if (kind === "discord") {
      if (typeof d.credential !== "string" || !/^[a-z][a-z0-9-]{0,59}$/.test(d.credential)) bad("invalid credential profile");
      if (!Array.isArray(d.channels) || !d.channels.length || d.channels.length > 20 || d.channels.some(c => typeof c !== "string" || !/^[0-9]{1,20}$/.test(c))) bad("channels must contain 1-20 Discord channel IDs");
      continue;
    }
    if (kind === "postgres") {
      for (const key of ["container", "database", "user"]) if (typeof d[key] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(d[key] as string)) bad(`invalid ${key}`);
      continue;
    }
    if (!Array.isArray(d.argv) || d.argv.length < 1 || d.argv.length > 64 || d.argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))) bad("argv must contain 1-64 strings without NUL");
    const argv = d.argv as string[];
    if (!argv[0] || (!argv[0].startsWith("/") && /[/\\]/.test(argv[0]))) bad("argv[0] must be an executable name or absolute path");
    if (d.params !== undefined && !object(d.params)) bad("params must be an object");
    const params = (d.params ?? {}) as Record<string, unknown>;
    for (const [key, rawParam] of Object.entries(params)) {
      if (!/^[^{}\0\r\n]+$/.test(key)) bad(`invalid param name ${key}`);
      if (!object(rawParam)) bad(`param ${key} must be an object`);
      const p = rawParam as Record<string, unknown>;
      if (Object.keys(p).some((k) => !["description", "pattern", "default"].includes(k))) bad(`unknown key in param ${key}`);
      if (typeof p.description !== "string" || typeof p.pattern !== "string") bad(`param ${key} needs description and pattern`);
      let regex: RegExp;
      try { regex = paramPattern(p.pattern as string); } catch { bad(`param ${key} has an invalid pattern`); }
      if (p.default !== undefined && (typeof p.default !== "string" || p.default.length > 200 || /[\0\r\n]/.test(p.default) || !regex!.test(p.default))) bad(`param ${key} default does not match its pattern or value limits`);
    }
    const used = new Set<string>();
    for (const arg of argv) {
      const rest = arg.replace(/\{([^{}]+)\}/g, (_, key: string) => {
        if (!Object.hasOwn(params, key)) bad(`undeclared placeholder {${key}}`);
        used.add(key);
        return "";
      });
      if (/[{}]/.test(rest)) bad("literal braces are not allowed");
    }
    for (const key of Object.keys(params)) if (!used.has(key)) bad(`unused param ${key}`);
  }
}
