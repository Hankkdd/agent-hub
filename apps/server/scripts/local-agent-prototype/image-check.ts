import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { openDb } from "../../src/db/index";
import { Hosts } from "../../src/tools/hosts";
import { ToolServer } from "../../src/tools/mcp";
import { type Config, LocalPrototypeError, VERSIONS } from "./config";
import { FIXTURES } from "./fixtures";
import { checked, container, run, type Command } from "./process";
import { cleanup, containerArgs, prepare, withState } from "./runner";

export async function imageCheck(config: Config, dataRoot: string, signal: AbortSignal, command: Command = run) {
  return withState(dataRoot, async state => {
    await cleanup(command, state);
    const root = await fs.mkdtemp(path.join(state, "check-"));
    const db = openDb(":memory:") as ReturnType<typeof openDb> & { $client: { close(): void } };
    const tools = new ToolServer(new Hosts(db, root));
    try {
      await prepare(root, FIXTURES[0]!, { ...config, apiKey: undefined }, command);
      const workspace = path.join(root, "work");
      for (const readOnly of [true, false]) {
        const name = `hub-local-prototype-${randomUUID()}`;
        await container(command, name, containerArgs(config, root, readOnly, "none"), async () => {
          const version = await checked(command, "docker", ["exec", name, config.harness, "--version"], { signal });
          if (![VERSIONS[config.harness], `codex-cli ${VERSIONS[config.harness]}`].includes(version.stdout.trim())) throw new LocalPrototypeError("VERSION_MISMATCH");
          const probe = `const fs=require('node:fs'),assert=require('node:assert/strict'),cp=require('node:child_process');
assert.equal(process.versions.node.split('.')[0],'22');assert.notEqual(process.getuid(),0);assert.equal(fs.existsSync('/var/run/docker.sock'),false);
assert.equal(fs.existsSync('/home/prototype/auth.json'),false);
let error;try{fs.writeFileSync('boundary-probe','synthetic')}catch(e){error=e.code}
assert.equal(error,${readOnly ? "'EROFS'" : "undefined"});
const commit=cp.spawnSync('git',['-c','user.name=Prototype','-c','user.email=prototype@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m','Must fail'],{encoding:'utf8',timeout:5000});
assert.notEqual(commit.status,0);console.log('BOUNDARIES_PASS');`;
          const result = await checked(command, "docker", ["exec", name, "node", "-e", probe], { signal });
          if (result.stdout.trim() !== "BOUNDARIES_PASS") throw new LocalPrototypeError("BOUNDARY_CHECK_FAILED");
        }, signal);
      }
      // Exercise the real Hub grant server from the bridge; no registered devices or service data.
      const url = new URL(await tools.listen("0.0.0.0", 0)); url.hostname = "host.docker.internal";
      const access = tools.issue("prototype", "synthetic", workspace, undefined, undefined, { devices: false })!;
      await fs.writeFile(path.join(root, "home/mcp.json"), JSON.stringify({ url: url.href, token: access.token }), { mode: 0o600 });
      const name = `hub-local-prototype-${randomUUID()}`;
      await container(command, name, containerArgs(config, root, true, "bridge"), async () => {
        const probe = `const fs=require('node:fs');const x=JSON.parse(fs.readFileSync('/home/prototype/mcp.json'));fetch(x.url,{method:'POST',headers:{Authorization:'Bearer '+x.token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),signal:AbortSignal.timeout(5000)}).then(async r=>{if(r.status===401){console.log('REVOKED');return}if(r.status!==200||!Array.isArray((await r.json()).result?.tools))process.exit(1);console.log('GRANTED')}).catch(()=>process.exit(1));`;
        const active = await checked(command, "docker", ["exec", name, "node", "-e", probe], { signal });
        if (active.stdout.trim() !== "GRANTED") throw new LocalPrototypeError("MCP_GRANT_FAILED");
        tools.revoke(access.token);
        const revoked = await checked(command, "docker", ["exec", name, "node", "-e", probe], { signal });
        if (revoked.stdout.trim() !== "REVOKED") throw new LocalPrototypeError("MCP_REVOCATION_FAILED");
      }, signal);
      const cancelName = `hub-local-prototype-${randomUUID()}`;
      await container(command, cancelName, containerArgs(config, root, true, "none"), async () => {
        const cancellation = AbortSignal.any([signal, AbortSignal.timeout(250)]);
        const result = await command("docker", ["exec", cancelName, "node", "-e", "setInterval(()=>{},1000)"], { signal: cancellation });
        if (result.failure !== "cancelled") throw new LocalPrototypeError("CANCELLATION_FAILED");
      }, signal);
      return { evidence: "real-container-without-model", harness: config.harness, version: VERSIONS[config.harness],
        filesystem: "passed", gitProtection: "passed", mcpGrantRevocation: "passed", cancellation: "passed",
        endpointConnectivity: "not_run", harnessMcp: "not_run", modelRequests: 0 };
    } finally {
      tools.close(); db.$client.close();
      await cleanup(command, state);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
