import { AppConfig } from "./config.ts";
import { serve } from "https://deno.land/std/http/server.ts";
import { CID } from "npm:multiformats/cid";
import { sha256 } from "npm:multiformats/hashes/sha2";
import { DidResolver, HandleResolver } from "npm:@atproto/identity";
import * as dagCbor from "npm:@ipld/dag-cbor";
import { validateLiveQuery } from "./live-utils.ts";

const ZOMBIE_LIFETIME_MS = 5 * 60 * 1000;

declare global {
  interface WebSocket {
    isAlive: boolean;
    ping(): void;
    terminate?(): void;
  }
}

export interface SubscriptionResult {
  uri: string;
  sortValues: unknown[];
}

export interface Subscription {
  esQuery: Record<string, unknown>;
  clients: Set<WebSocket>;
  ecid: string;
  result: SubscriptionResult[];
  zombieTimer?: number;
}

export const subscriptions = new Map<string, Subscription>();

export async function computeCid(data: unknown): Promise<string> {
  const encodedBytes = dagCbor.encode(data);
  const hash = await sha256.digest(encodedBytes);
  return CID.create(1, dagCbor.code, hash).toString();
}

function corsHeaders(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

export function setupXRPCServer(config: AppConfig) {
  serve(
    async (req) => {
      const { pathname, searchParams } = new URL(req.url);

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      if (
        pathname === "/xrpc/party.whey.esav.esSync" &&
        req.headers.get("upgrade") === "websocket"
      ) {
        const { socket, response } = Deno.upgradeWebSocket(req);
        handleWebSocket(socket, config);
        return response;
      }

      if (pathname === "/xrpc/party.whey.esav.resolveIdentity") {
        try {
          const handle = searchParams.get("handle");
          const did = searchParams.get("did");
          const clientCid = searchParams.get("cid");
          const includeBskyProfile = searchParams.get("includeBskyProfile");

          if (!handle && !did) {
            return new Response("handle or did parameter is required", {
              status: 400,
              headers: corsHeaders(),
            });
          }

          const identity = await resolveWithHandleOrDid({
            handle: handle ?? undefined,
            did: did ?? undefined,
          });

          const finalResponse: Record<string, unknown> = {
            ...identity,
          };

          if (includeBskyProfile) {
            finalResponse.profile = await getProfileRecord(identity.pdsUrl, identity.did);
          }

          const newCid = await computeCid(finalResponse);

          if (clientCid && clientCid === newCid) {
            return new Response(null, { status: 304, headers: corsHeaders() });
          }

          return new Response(JSON.stringify(finalResponse), {
            status: 200,
            headers: { ...corsHeaders(), "Content-Type": "application/json" },
          });
        } catch (error) {
          const errorMessage =
            error instanceof Error
              ? error.message
              : "An unknown error occurred";
          return new Response(errorMessage, {
            status: 500,
            headers: corsHeaders(),
          });
        }
      }

      if (
        pathname === "/xrpc/com.example.prototypeESQuery" ||
        pathname === "/xrpc/party.whey.esav.esQuery"
      ) {
        let esQuery: Record<string, unknown>;
        const clientCid: string | null = searchParams.get("cid");

        if (req.method === "POST") {
          try {
            esQuery = await req.json();
          } catch {
            return new Response("Invalid JSON body", {
              status: 400,
              headers: corsHeaders(),
            });
          }
        } else if (req.method === "GET") {
          const queryParam = searchParams.get("q");
          if (!queryParam)
            return new Response("Missing 'q'", {
              status: 400,
              headers: corsHeaders(),
            });

          try {
            esQuery = JSON.parse(queryParam);
          } catch {
            return new Response("Invalid JSON in 'q'", {
              status: 400,
              headers: corsHeaders(),
            });
          }
        } else {
          return new Response("Method not allowed", {
            status: 405,
            headers: corsHeaders(),
          });
        }

        try {
          const esRes = await fetch(
            `${config.es_url}/${config.index_name}/_search`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(esQuery),
            }
          );

          if (!esRes.ok) {
            const errText = await esRes.text();
            return new Response(`Elasticsearch error: ${errText}`, {
              status: 500,
              headers: corsHeaders(),
            });
          }

          const result = await esRes.json();
          const newCid = await computeCid(result);

          if (clientCid && clientCid === newCid) {
            return new Response(null, { status: 304, headers: corsHeaders() });
          }

          return new Response(JSON.stringify(result), {
            status: 200,
            headers: { ...corsHeaders(), "Content-Type": "application/json" },
          });
        } catch (error) {
          const errorMessage =
            error instanceof Error
              ? error.message
              : "An unknown error occurred";
          return new Response(errorMessage, {
            status: 500,
            headers: corsHeaders(),
          });
        }
      }

      return new Response("Not found", { status: 404, headers: corsHeaders() });
    },
    { port: Number(config.serve_port) }
  );
  console.log(`XRPC server running on http://localhost:${config.serve_port}`);
}

function cleanupClient(ws: WebSocket) {
  console.log("WebSocket client disconnected. Cleaning up subscriptions.");
  for (const [queryId, sub] of subscriptions.entries()) {
    if (sub.clients.has(ws)) {
      handleUnsubscribe(ws, queryId);
      // sub.clients.delete(ws);
      // if (sub.clients.size === 0) {
      //   subscriptions.delete(queryId);
      //   console.log(`Cleaned up empty subscription for queryId: ${queryId}`);
      // }
    }
  }
}

function handleWebSocket(ws: WebSocket, config: AppConfig) {
  console.log("WebSocket client connected.");
  ws.isAlive = true;
  
  const pingInterval = setInterval(() => {
    if (!ws.isAlive) {
      console.log('Terminating dead WebSocket connection');
      return ws.close();
    }
    ws.isAlive = false;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
  }, 30000);

  const onMessage = async (event: MessageEvent) => {
    if (typeof event.data !== 'string') return;
    
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_err) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
      return;
    }

    switch (msg.type) {
      case 'pong':
        ws.isAlive = true;
        break;
      case 'subscribe':
        if (msg.queryId && msg.esquery) {
          await handleSubscribe(ws, msg.queryId, msg.esquery, config, msg.ecid);
        } else {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid subscribe message', request: msg }));
        }
        break;
      case 'unsubscribe':
        if (msg.queryId) {
          handleUnsubscribe(ws, msg.queryId);
        } else {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid unsubscribe message', request: msg }));
        }
        break;
      default:
        ws.send(JSON.stringify({ type: 'error', error: 'Unknown message type', request: msg }));
        break;
    }
  };

  const onClose = () => { clearInterval(pingInterval); cleanupClient(ws); };
  const onError = (e: Event) => { console.error('WebSocket error:', e); onClose(); };

  ws.addEventListener('message', onMessage);
  ws.addEventListener('close', onClose);
  ws.addEventListener('error', onError);
}

async function handleSubscribe(
  ws: WebSocket,
  queryId: string,
  esQuery: Record<string, unknown>,
  config: AppConfig,
  clientEcid?: string
) {
  try {
    validateLiveQuery(esQuery);
  } catch (err) {
    console.error(`Invalid live query for queryId ${queryId}: ${err}`);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: "error",
        queryId,
        error: `Invalid query for live subscription: ${err}`
      }));
    }
    return;
  }

  let existingSub = subscriptions.get(queryId);

  // a subscription (active or zombie) already exists
  if (existingSub) {
    // if the new query is different, the old state is invalid.
    if (JSON.stringify(esQuery) !== JSON.stringify(existingSub.esQuery)) {
        console.log(`[Sync] Query for ${queryId} has changed. Purging old state and re-running.`);
        if (existingSub.zombieTimer) clearTimeout(existingSub.zombieTimer);
        subscriptions.delete(queryId);
        existingSub = undefined;
    } else {
        // if the query is the same. lets revive it if its a zombie
        if (existingSub.zombieTimer) {
          console.log(`[Zombie] Reviving zombie subscription: ${queryId}`);
          clearTimeout(existingSub.zombieTimer);
          delete existingSub.zombieTimer;
        }
        
        existingSub.clients.add(ws);
        
        // only if the ecid is still salvageable
        if (clientEcid && existingSub.ecid === clientEcid) {
          console.log(`[Sync] Client for ${queryId} is already up-to-date. No-op.`);
          return; 
        }

        console.log(`[Sync] Client for ${queryId} is out of sync. Re-running ES query.`);
    }
  }



  // if (clientEcid && existingSub && existingSub.ecid === clientEcid) {
  //   console.log(`Client re-subscribed to ${queryId} with matching ECID.`);
  //   existingSub.clients.add(ws);
  //   return;
  // }

  console.log(`Performing full sync for queryId: ${queryId}`);
  try {
    const esRes = await fetch(
      `${config.es_url}/${config.index_name}/_search`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(esQuery),
      }
    );

    if (!esRes.ok) throw new Error(`Elasticsearch error: ${await esRes.text()}`);

    const esResult = await esRes.json();
    const hits = esResult.hits?.hits ?? [];

    const documents: Record<string, { cid: string, doc: Record<string, unknown> }> = {};
    const newResultState: SubscriptionResult[] = [];

    for (const hit of hits) {
      const uri = hit._id as string;
      const source = hit._source;
      
      newResultState.push({
        uri: uri,
        sortValues: hit.sort || [],
      });

      documents[uri] = {
        cid: source['$metadata.cid'],
        doc: source,
      };
    }
    
    const resultUris = newResultState.map(item => item.uri);
    const newEcid = await computeCid(resultUris);

    if (existingSub) {
      existingSub.clients.add(ws);
      existingSub.result = newResultState;
      existingSub.ecid = newEcid;
      existingSub.esQuery = esQuery;
    } else {
      subscriptions.set(queryId, {
        esQuery,
        clients: new Set([ws]),
        ecid: newEcid,
        result: newResultState,
      });
    }

    ws.send(JSON.stringify({
      type: "query-delta",
      documents,
      queries: {
        [queryId]: {
          ecid: newEcid,
          result: resultUris,
        }
      }
    }));

  } catch (err) {
    console.error(`Error subscribing client to query ${queryId}:`, err);
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "error", queryId, error: `Subscription failed: ${err instanceof Error ? err.message : 'Unknown error'}` }));
    }
  }
}

function transitionToZombie(queryId: string) {
  const sub = subscriptions.get(queryId);
  if (!sub || sub.clients.size > 0) {
    return;
  }
  
  if (sub.zombieTimer) {
    clearTimeout(sub.zombieTimer);
  }

  console.log(`[Zombie] Subscription ${queryId} has no clients. Entering zombie state for 5 minutes.`);

  sub.zombieTimer = setTimeout(() => {
    subscriptions.delete(queryId);
    console.log(`[Zombie] Purged zombie subscription: ${queryId}`);
  }, ZOMBIE_LIFETIME_MS);
}

function handleUnsubscribe(ws: WebSocket, queryId: string) {
  const sub = subscriptions.get(queryId);
  if (!sub) return;
  sub.clients.delete(ws);
  console.log(`[Sync] Client unsubscribed from ${queryId}. Remaining clients: ${sub.clients.size}`);

  if (sub.clients.size === 0) {
    transitionToZombie(queryId);
  }
  // if (sub.clients.size === 0) {
  //   subscriptions.delete(queryId);
  //   console.log(`Subscription removed for queryId: ${queryId} (last client disconnected)`);
  // } else {
  //   console.log(`Client unsubscribed from ${queryId}`);
  // }
}

declare global {
  interface WebSocket {
    isAlive: boolean;
    ping(): void;
    terminate?(): void;
  }
}

async function getServiceEndpointFromDid(
  did: string
): Promise<{ serviceEndpoint: string; handle?: string }> {
  const didres = new DidResolver({});
  const doc = await didres.resolve(did) as {
    service?: Array<{
      type: string;
      serviceEndpoint: string;
    }>;
    alsoKnownAs?: string[];
    [key: string]: unknown;
  } | null;
  if (!doc) {
    throw new Error(`Could not resolve DID document for: ${did}`);
  }
  const endpointRaw = doc.service?.find(
    (s: any) => s.type === "AtprotoPersonalDataServer"
  )?.serviceEndpoint;
  if (!endpointRaw) {
    throw new Error(`Service endpoint not found for DID: ${did}`);
  }
  function getServiceEndpointString(endpoint: unknown): string {
    if (typeof endpoint === "string") return endpoint;
    if (
      typeof endpoint === "object" &&
      endpoint &&
      "uri" in endpoint &&
      typeof endpoint.uri === "string"
    ) {
      return endpoint.uri;
    }
    throw new Error("Unsupported serviceEndpoint format");
  }
  const serviceEndpoint = getServiceEndpointString(endpointRaw);
  let handle: string | undefined;
  if (Array.isArray(doc.alsoKnownAs) && doc.alsoKnownAs.length > 0) {
    const aka = doc.alsoKnownAs[0];
    if (typeof aka === "string" && aka.startsWith("at://")) {
      handle = aka.slice("at://".length);
    }
  }
  return { serviceEndpoint, handle };
}

async function resolveWithHandleOrDid({
  handle,
  did,
}: {
  handle?: string;
  did?: string;
}): Promise<{ did: string; pdsUrl: string; handle?: string }> {
  if (did) {
    const { serviceEndpoint, handle: resolvedHandle } =
      await getServiceEndpointFromDid(did);
    return {
      did,
      pdsUrl: serviceEndpoint,
      handle: resolvedHandle,
    };
  } else if (handle) {
    const hdlres = new HandleResolver();
    const resolvedDid = await hdlres.resolve(handle);
    if (!resolvedDid) {
      throw new Error(`Could not resolve handle: ${handle}`);
    }
    const { serviceEndpoint } = await getServiceEndpointFromDid(resolvedDid);
    return { did: resolvedDid, pdsUrl: serviceEndpoint, handle };
  } else {
    throw new Error("Either handle or did must be provided");
  }
}

async function getProfileRecord(
  pdsUrl: string,
  did: string
): Promise<string | undefined> {
  try {
    const profileUrl = `${pdsUrl}/xrpc/com.atproto.repo.getRecord?repo=${did}&collection=app.bsky.actor.profile&rkey=self`;
    const response = await fetch(profileUrl);
    if (!response.ok) {
      console.warn(
        `Failed to fetch profile for ${did} from ${pdsUrl}: ${response.status}`
      );
      return undefined;
    }
    const data = await response.json();
    //const cid = data?.value?.avatar?.ref?.["$link"];
    //const pfpurl = `${pdsUrl}/xrpc/com.atproto.sync.getBlob?did=${did}&cid=${cid}`;
    return data.value;
  } catch (error) {
    console.error(`Error fetching profile record for ${did}:`, error);
    return undefined;
  }
}
