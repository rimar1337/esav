import { readConfig } from "./config.ts";
import { startFirehose } from "./firehose.ts";
import { ensureIndexMapping, type IndexerEvent } from "./indexer.ts";
import { setupXRPCServer } from "./xrpc.ts";
import { processEventForSync } from "./sync.ts";
import { parseArgs } from "jsr:@std/cli";

async function main() {
  const config = await readConfig("./config.json");

  const args = parseArgs(Deno.args)

  // prepare indexes
  await ensureIndexMapping(config);

  setupXRPCServer(config);

  startFirehose({
    config,
    onEvent: (event: IndexerEvent) => {
      // ESAV Live !!!
      return processEventForSync(event);
    },
    forcedCursor: args["force-cursor"]
  });

  console.log("Server started and listening for events");
}

main().catch(err => {
  console.error("Fatal error in main:", err);
  Deno.exit(1);
});