import { AppConfig } from "./config.ts";

function atUriParts(uri: string) {
  const parts = uri.split("/");
  return {
    did: parts[2],
    collection: parts[3],
    rkey: parts[4],
  };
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

  for (const [jsonPath, { id }] of Object.entries(indexSpec)) {
    const pathSegments = jsonPath.split(".");
    let value = record;
    for (const segment of pathSegments) {
      if (typeof value !== "object" || value === null) {
        value = undefined;
        break;
      }
      value = value[segment];
    }

    if (value !== undefined) {
      result[id] = value;
    }
  }

  return result;
}

export async function indexDocument(
  config: AppConfig,
  uri: string,
  record: any,
  cid: string,
  indexedAt: string
) {
  const { did, collection, rkey } = atUriParts(uri);
  const recordType = collection;

  const indexSpec = config.index_fields?.[recordType];
  if (!indexSpec) return; // skip if record type not configured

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

  if (!res.ok) {
    console.error("Indexing failed:", await res.text());
  }
}

export async function deleteDocument(config: AppConfig, uri: string) {
  const res = await fetch(
    `${config.es_url}/${config.index_name}/_doc/${encodeURIComponent(uri)}`,
    {
      method: "DELETE",
    }
  );

  if (!res.ok && res.status !== 404) {
    console.error("Delete failed:", await res.text());
  }
}