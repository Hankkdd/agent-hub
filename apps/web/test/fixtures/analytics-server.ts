/** Isolated loopback fixture for exercising the actual analytics API. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Server } from "node:http";
import type Database from "better-sqlite3";
import { openDb, schema, type Db } from "../../../server/src/db";
import { FakeAdapter } from "../../../server/src/agents/fake";
import { Hub } from "../../../server/src/core/hub";
import { createApp } from "../../../server/src/app";

const require = createRequire(path.resolve("package.json"));
const { serve } = require("@hono/node-server") as typeof import("@hono/node-server");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-ui-integration-"));
const db = openDb(path.join(root, "fixture.db"));
const fake = new FakeAdapter();
const hub = new Hub({ db, dataDir: root, agents: { claude: fake, codex: fake }, maxConcurrent: 1 });
const token = "fictional-analytics-fixture";
const app = createApp(hub, token);
const recent = new Date(Date.now() - 86_400_000).toISOString();
const older = new Date(Date.now() - 20 * 86_400_000).toISOString();
const project = path.join(root, "project & sample");
db.insert(schema.tasks).values([
  { id: "named", title: "Named task", workflow: "chat", status: "done", options: {}, workspace: { repoPath: project, state: "discarded" }, createdAt: recent, updatedAt: recent },
  { id: "other", title: "Other task", workflow: "chat", status: "waiting_user", options: {}, createdAt: older, updatedAt: older },
]).run();
function event(seq: number, type: string, payload: object) {
  db.insert(schema.events).values({ id: `event-${seq}`, taskId: "named", seq, type, payload, createdAt: recent }).run();
}
for (let i = 1; i <= 55; i++) event(i, "test_result", { exitCode: i % 2, output: "", command: "fixture", operationId: "pr" });
const counters = { input: 100, output: null, cachedInput: 20, cacheWriteInput: null, reasoningOutput: null };
const observation = { source: "codex.turn.completed.usage", inputSemantics: "unknown", models: [{ counters }], threadAggregate: { counters } };
event(56, "invocation_finished", { provider: "codex", endedAt: recent, usage: { observation, previousObservation: null, models: [{ counters }], counters, inputInclusiveCache: null, availability: "recorded", partial: true } });
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, info => console.log(JSON.stringify({ port: info.port, project })));
async function shutdown() {
  (server as Server).closeAllConnections(); server.close(); await hub.shutdown(100);
  (db as Db & { $client: Database.Database }).$client.close(); fs.rmSync(root, { recursive: true, force: true }); process.exit(0);
}
process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
