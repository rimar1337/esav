import { AppConfig } from "./config.ts";

function atUriParts(uri: string) {
  const parts = uri.split("/");
  return {
    did: parts[2],
    collection: parts[3],
    rkey: parts[4],
  };
}

function flattenValues(input: unknown): unknown[] {
  const result: unknown[] = [];

  function recurse(value: unknown) {
    if (value === null || typeof value !== "object") {
      result.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) recurse(item);
    } else if (value) {
      for (const key in value) {
        recurse((value as Record<string, unknown>)[key]);
      }
    }
  }

  recurse(input);
  return result;
}

export async function ensureIndexMapping(config: AppConfig) {
  const properties: Record<string, any> = {};

  for (const fields of Object.values(config.index_fields)) {
    for (const { id, type } of Object.values(fields)) {
      properties[id] = {
        type: type === "text" ? "text" : "keyword"
      };
    }
  }

  for (const key of [
    "$metadata.uri",
    "$metadata.cid",
    "$metadata.indexedAt",
    "$metadata.did",
    "$metadata.collection",
    "$metadata.rkey",
  ]) {
    properties[key] = { type: "keyword" };
  }

  await fetch(`${config.es_url}/${config.index_name}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mappings: { properties }
    }),
  });
}

function extractIndexedFields(
  record: any,
  indexSpec: Record<string, { id: string; type: string }>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [rawPath, { id }] of Object.entries(indexSpec)) {
    const [path, modifier] = rawPath.split("#");
    const pathSegments = path.split(".");

    let value = record;
    for (const segment of pathSegments) {
      if (typeof value !== "object" || value === null) {
        value = undefined;
        break;
      }
      value = value[segment];
    }

    if (value === undefined) continue;

    if (modifier === "flatten") {
      const flattened = flattenValues(value);
      if (flattened.length > 0) {
        result[id] = flattened;
      }
    } else {
      result[id] = value;
    }
  }

  return result;
}

export type IndexerEvent = 
  | { type: 'index'; uri: string; data: Record<string, unknown> }
  | { type: 'delete'; uri: string };

export type OnEventCallback = (event: IndexerEvent) => Promise<void> | void;

export async function indexDocument(
  config: AppConfig,
  onEvent: OnEventCallback,
  uri: string,
  record: Record<string, unknown>,
  cid: string,
  indexedAt: string
) {
  const { did, collection, rkey } = atUriParts(uri);
  const recordType = collection;

  const indexSpec = config.index_fields?.[recordType];
  //if (!indexSpec) return;

  const indexedFields = extractIndexedFields(record, indexSpec);

  const metadata = {
    "$metadata.uri": uri,
    "$metadata.cid": cid,
    "$metadata.indexedAt": indexedAt,
    "$metadata.did": did,
    "$metadata.collection": collection,
    "$metadata.rkey": rkey,
  };

  const body = {
    ...metadata,
    ...indexedFields,
    "$raw": record,
  };

  const res = await fetch(
    `${config.es_url}/${config.index_name}/_doc/${encodeURIComponent(uri)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  await onEvent({
    type: 'index',
    uri,
    data: body
  });

  if (!res.ok) {
    console.error("Indexing failed:", await res.text());
  }
}

export async function deleteDocument(
  config: AppConfig, 
  onEvent: OnEventCallback, 
  uri: string
) {
  const res = await fetch(
    `${config.es_url}/${config.index_name}/_doc/${encodeURIComponent(uri)}`,
    {
      method: "DELETE",
    }
  );
  await onEvent({
    type: 'delete',
    uri
  });

  if (!res.ok && res.status !== 404) {
    console.error("Delete failed:", await res.text());
  }
}