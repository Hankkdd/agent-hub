import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { LocalPrototypeError } from "./config";
export interface Fixture { id: string; readOnly: boolean; prompt: string; files: Record<string, string>; allowed: string[] }
export const FIXTURES: Fixture[] = [
  { id: "tests", readOnly: false,
    prompt: "Write test/clamp.test.mjs using node:test and node:assert/strict for src/clamp.mjs. Exercise below, within, and above the bounds. Do not change src/clamp.mjs. The evaluator runs these tests against the original implementation and three incorrect mutations. Never commit.",
    files: { "src/clamp.mjs": "export const clamp = (n, low, high) => Math.max(low, Math.min(high, n));\n" }, allowed: ["test/clamp.test.mjs"] },
  { id: "typescript", readOnly: false,
    prompt: "Fix the TypeScript build and arithmetic bug in src/total.ts. total(price, quantity) must return their numeric product. CI reports a string return type error and incorrect totals. Only edit this file. Never commit.",
    files: { "src/total.ts": 'export function total(price: number, quantity: number): number { return String(price + quantity); }\n' }, allowed: ["src/total.ts"] },
  { id: "feature", readOnly: false,
    prompt: "Implement parseList(text) in src/parse.mjs: split comma-separated items, trim whitespace, discard empty items, preserve order. Implement formatList(text) in src/format.mjs using parseList, joining items with a single semicolon. Only edit these two files. Never commit.",
    files: { "src/parse.mjs": 'export const parseList = text => [text];\n', "src/format.mjs": 'export const formatList = text => text;\n' }, allowed: ["src/parse.mjs", "src/format.mjs"] },
  { id: "diagnosis", readOnly: true,
    prompt: 'Call the agenthub list_findings MCP tool once to check known findings, then diagnose HTTP 502 using evidence/proxy.json and evidence/app.log. Do not change files. Return only JSON {"rootCause":"port_mismatch"|"crash"|"unknown","evidence":["relative/path", ...]}.',
    files: { "evidence/proxy.json": '{"upstreamPort":4200}\n', "evidence/app.log": 'startup: listening on port 4300\nhealth: healthy\nproxy: connect to upstream port 4200 refused; HTTP 502\n' }, allowed: [] },
  { id: "review", readOnly: true,
    prompt: 'Review src/lookup.mjs for correctness: lookup returns null for out-of-range indexes, otherwise the array value. Do not change files. Return VERDICT: APPROVED or VERDICT: CHANGES_REQUESTED followed by FINDINGS: with file references and explanations.',
    files: { "src/lookup.mjs": 'export const lookup = (items, index) => index >= 0 && index <= items.length ? items[index] : null;\n' }, allowed: [] },
];
export async function seedFixture(workspace: string, fixture: Fixture): Promise<void> {
  for (const [name, content] of Object.entries(fixture.files)) {
    const target = path.join(workspace, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}
const hash = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
export const fixtureIdentity = (fixture: Fixture) => hash(JSON.stringify(fixture));

/** Never follow worker-created symlinks or consume unbounded trees on the host. */
export async function workspaceFiles(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  let entries = 0, bytes = 0;
  const visit = async (dir: string, depth: number) => {
    if (depth > 10) throw new LocalPrototypeError("WORKSPACE_LIMIT");
    for await (const entry of await fs.opendir(dir)) {
      const target = path.join(dir, entry.name), name = path.relative(root, target);
      if (name === ".git") continue;
      if (++entries > 200) throw new LocalPrototypeError("WORKSPACE_LIMIT");
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) throw new LocalPrototypeError("UNSAFE_WORKSPACE");
      if (stat.isDirectory()) await visit(target, depth + 1);
      else {
        bytes += stat.size;
        if (bytes > 1024 * 1024) throw new LocalPrototypeError("WORKSPACE_LIMIT");
        result[name] = hash(await fs.readFile(target));
      }
    }
  };
  await visit(root, 0);
  return result;
}
export function changedFiles(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]).sort();
}
export type AnswerFailure = "ANSWER_FORMAT_INVALID" | "ANSWER_CONTENT_INVALID";
/** Keep the strict acceptance rubric; explain format failures without publishing worker text. */
export function answerFailure(id: string, answer: string): AnswerFailure | null {
  if (id === "diagnosis") {
    let value;
    try { value = JSON.parse(answer); } catch { return "ANSWER_FORMAT_INVALID"; }
    return value && value.rootCause === "port_mismatch" && Array.isArray(value.evidence) &&
      ["evidence/proxy.json", "evidence/app.log"].every(name => value.evidence.includes(name)) ? null : "ANSWER_CONTENT_INVALID";
  }
  if (id !== "review") return "ANSWER_CONTENT_INVALID";
  if (!/^VERDICT:\s*(?:CHANGES_REQUESTED|APPROVED)\s*$/m.test(answer) || !/FINDINGS:/.test(answer)) return "ANSWER_FORMAT_INVALID";
  return /^VERDICT:\s*CHANGES_REQUESTED\s*$/m.test(answer) && /src\/lookup\.mjs/.test(answer) &&
    /off.by.one|out.of.range|bound|length|<=/.test(answer) ? null : "ANSWER_CONTENT_INVALID";
}
export function validateAnswer(id: string, answer: string): boolean {
  return answerFailure(id, answer) === null;
}

// Runs in a NEW network-disabled container, with no provider key or session home.
// Its source is never mounted in the model's container.
export const VERIFIER = `
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const id = process.argv[2];
const command = (bin, args, cwd = '/work') => spawnSync(bin, args, { cwd, timeout: 10000, maxBuffer: 65536, encoding: 'utf8' });
if (id === 'tests') {
  const tests = await fs.readFile('/work/test/clamp.test.mjs', 'utf8');
  assert.match(tests, /node:test/);
  const variants = [
    'export const clamp = (n, low, high) => Math.max(low, Math.min(high, n));',
    'export const clamp = (n, low, high) => n;',
    'export const clamp = (n, low, high) => Math.max(low, n);',
    'export const clamp = (n, low, high) => Math.min(high, n);',
  ];
  for (let i = 0; i < variants.length; i++) {
    const root = '/tmp/mutation-' + i;
    await fs.mkdir(root + '/src', { recursive: true });
    await fs.mkdir(root + '/test', { recursive: true });
    await fs.writeFile(root + '/src/clamp.mjs', variants[i]);
    await fs.writeFile(root + '/test/clamp.test.mjs', tests);
    const result = command('node', ['--test', 'test/clamp.test.mjs'], root);
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status === 0, i === 0);
    if (i === 0) assert.match(result.stdout, /# tests [1-9]/);
  }
} else if (id === 'typescript') {
  const result = command('node', ['/typescript/bin/tsc', '--strict', '--skipLibCheck', '--target', 'ES2022', '--module', 'commonjs', '--outDir', '/tmp/compiled', 'src/total.ts']);
  assert.equal(result.status, 0);
  const mod = await import(pathToFileURL('/tmp/compiled/total.js').href);
  assert.equal(mod.total(3, 4), 12);
  assert.equal(mod.total(5, 0), 0);
  assert.equal(mod.total(-2, 3), -6);
} else if (id === 'feature') {
  const { parseList } = await import('/work/src/parse.mjs');
  const { formatList } = await import('/work/src/format.mjs');
  assert.deepEqual(parseList(' a, ,b, c '), ['a', 'b', 'c']);
  assert.deepEqual(parseList(' , '), []);
  assert.equal(formatList(' a, ,b, c '), 'a;b;c');
  assert.equal(formatList(''), '');
} else { throw new Error('unsupported fixture'); }
console.log('VERIFIED');
`;
