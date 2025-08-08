import { AppConfig } from "./config.ts";
import { indexDocument, deleteDocument, type OnEventCallback } from "./indexer.ts";

interface FirehoseOptions {
  config: AppConfig;
  onEvent: OnEventCallback;
  forcedCursor?: string;
}

export function startFirehose({ config, onEvent, forcedCursor }: FirehoseOptions) {
  let lastCursor: number | null = null;

  const connect = () => {
    const url = new URL(config.jetstream_url);
    if (lastCursor !== null) {
      url.searchParams.set("cursor", lastCursor.toString());
    }
    if (forcedCursor) {
      console.log("using forced cursor: ", forcedCursor)
      url.searchParams.set("cursor", forcedCursor);
    }

    const ws = new WebSocket(url.toString());

    ws.onopen = () => {
      console.log("Connected to Jetstream", lastCursor !== null ? `(resuming from cursor ${lastCursor})` : "");
    };

    ws.onmessage = async (msg) => {
      const data = msg.data instanceof Blob ? await msg.data.text() : msg.data;
      const evt = JSON.parse(data);

      if (!evt?.commit) return;

      lastCursor = evt.time_us;

      const opType = evt.commit.operation;
      const cid = evt.commit.cid;
      const collection = evt.commit.collection;
      const rkey = evt.commit.rkey;
      const aturi = `at://${evt.did}/${collection}/${rkey}`;
      const record = evt.commit.record;
      const indexedAt = new Date(evt.time_us / 1000).toISOString();

      if (!config.record_types.includes(collection)) return;

      if (opType === "create" || opType === "update") {
        await indexDocument(config, onEvent, aturi, record, cid, indexedAt);
      } else if (opType === "delete") {
        await deleteDocument(config, onEvent, aturi);
      }
    };

    ws.onerror = (e) => {
      console.error("Jetstream WebSocket error:", e);
    };

    ws.onclose = (e) => {
      console.warn("Jetstream disconnected. Attempting to reconnect in 1 second...", e.reason);
      setTimeout(connect, 1000);
    };
  };

  connect();
}