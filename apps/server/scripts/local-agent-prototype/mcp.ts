import { openDb } from "../../src/db/index";
import { Hosts } from "../../src/tools/hosts";
import { ToolServer } from "../../src/tools/mcp";

/** Only synthetic findings are visible. Recording is rejected, and no devices are registered. */
export async function syntheticMcp(workspace: string) {
  const db = openDb(":memory:") as ReturnType<typeof openDb> & { $client: { close(): void } };
  const tools = new ToolServer(new Hosts(db, workspace));
  let reads = 0;
  try {
    const url = new URL(await tools.listen("0.0.0.0", 0)); url.hostname = "host.docker.internal";
    const access = tools.issue("prototype", "synthetic", workspace, undefined, {
      record: async () => { throw new Error("Read-only prototype"); },
      list: async () => { reads++; return { items: [] }; },
    }, { devices: false })!;
    return { url: url.href, token: access.token, reads: () => reads,
      close: () => { tools.revoke(access.token); tools.close(); db.$client.close(); } };
  } catch (error) { tools.close(); db.$client.close(); throw error; }
}
