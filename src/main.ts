import { readConfig } from "./config.ts";
import { startFirehose } from "./firehose.ts";
import { ensureIndexMapping } from "./indexer.ts";
import { setupXRPCServer } from "./xrpc.ts";

const config = await readConfig("./config.json");

// prepare indexes
ensureIndexMapping(config);

startFirehose(config);

setupXRPCServer(config);