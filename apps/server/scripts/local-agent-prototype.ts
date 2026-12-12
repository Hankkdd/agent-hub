import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, LocalPrototypeError } from "./local-agent-prototype/config";
import { parseProtocol } from "./local-agent-prototype/protocol";
import { FIXTURES } from "./local-agent-prototype/fixtures";
import { benchmark, cleanup, recoverLock, withState } from "./local-agent-prototype/runner";
import { imageCheck } from "./local-agent-prototype/image-check";
import { run } from "./local-agent-prototype/process";

export async function main(args = process.argv.slice(2), env = process.env): Promise<void> {
  const [command = "offline", selected] = args;
  if (args.length > 2 || !["offline", "image-check", "live", "cleanup"].includes(command) || (selected && (command !== "live" || !FIXTURES.some(x => x.id === selected)))) throw new LocalPrototypeError("INVALID_COMMAND");
  if (command === "offline") {
    const events = [{ type: "thread.started", thread_id: "fixture" }, { type: "turn.started" }, { type: "turn.completed", usage: {} }];
    parseProtocol("codex", events.map(x => JSON.stringify(x)).join("\n"));
    console.log(JSON.stringify({ evidence: "offline-fixture", fixtures: FIXTURES.map(x => x.id), modelRequests: 0, containerRequests: 0 }));
    return;
  }
  const dataRoot = env.AGENT_HUB_LOCAL_DATA;
  if (!dataRoot || !path.isAbsolute(dataRoot)) throw new LocalPrototypeError("EXPLICIT_DATA_ROOT_REQUIRED");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const relative = path.relative(repoRoot, path.resolve(dataRoot));
  if (relative !== "data" && !relative.startsWith(`data${path.sep}`) && !relative.startsWith(`..${path.sep}`)) throw new LocalPrototypeError("STATE_MUST_BE_OUTSIDE_SOURCE");
  if (command === "cleanup") {
    await recoverLock(dataRoot);
    await withState(dataRoot, state => cleanup(run, state));
    console.log(JSON.stringify({ cleanup: "passed", modelRequests: 0 }));
    return;
  }
  const config = readConfig(env);
  if (command === "live" && env.AGENT_HUB_LOCAL_LIVE !== "1") throw new LocalPrototypeError("EXPLICIT_LIVE_OPT_IN_REQUIRED");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
    if (command === "image-check") console.log(JSON.stringify(await imageCheck(config, dataRoot, controller.signal)));
    else {
      const reports = await benchmark(config, dataRoot, controller.signal, selected ? FIXTURES.filter(x => x.id === selected) : FIXTURES);
      console.log(JSON.stringify({ evidence: "live", reports, selection: "unverified_no_automatic_winner" }));
      if (!reports.length || reports.some(x => x.outcome !== "passed")) process.exitCode = 1;
    }
  } finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ failure: error instanceof LocalPrototypeError ? error.code : "LOCAL_PREREQUISITE_FAILED" }));
    process.exitCode = 1;
  });
}
