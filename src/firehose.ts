import { AppConfig } from "./config.ts";
import { indexDocument, deleteDocument } from "./indexer.ts";

export async function startFirehose(config: AppConfig) {
  const ws = new WebSocket(config.jetstream_url);

  ws.onopen = () => {
    console.log("Connected to Jetstream");
  };

  ws.onmessage = async (msg) => {
    const data = msg.data instanceof Blob ? await msg.data.text() : msg.data;
    const evt = JSON.parse(data);

    if (!evt?.commit) return;

    const opType = evt.commit.operation;
    const cid = evt.commit.cid;
    const collection = evt.commit.collection;
    const rkey = evt.commit.rkey;
    const aturi = `at://${evt.did}/${collection}/${rkey}`;
    const record = evt.commit.record;
    const indexedAt = new Date(evt.time_us / 1000).toISOString();

    if (!config.record_types.includes(collection)) return;

    if (opType === "create" || opType === "update") {
      await indexDocument(config, aturi, record, cid, indexedAt);
    } else if (opType === "delete") {
      await deleteDocument(config, aturi);
    }
  };

  ws.onerror = (e) => {
    console.error("Jetstream error:", e);
  };
}