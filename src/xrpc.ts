import { AppConfig } from "../src/config.ts";
import { serve } from "https://deno.land/std/http/server.ts";

export function setupXRPCServer(config: AppConfig) {
  serve(async (req) => {
    const url = new URL(req.url);

    if (url.pathname === "/xrpc/com.example.prototypeESQuery") {
      let esQuery: any;

      if (req.method === "POST") {
        try {
          esQuery = await req.json();
        } catch {
          return new Response("Invalid JSON body", { status: 400 });
        }
      } else if (req.method === "GET") {
        const queryParam = url.searchParams.get("q");
        if (!queryParam) {
          return new Response("Missing 'q'", { status: 400 });
        }

        try {
          esQuery = JSON.parse(queryParam);
        } catch {
          return new Response("Invalid JSON in 'q'", { status: 400 });
        }
      } else {
        return new Response("Method not allowed", { status: 405 });
      }

      const esRes = await fetch(`${config.es_url}/${config.index_name}/_search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(esQuery),
      });

      if (!esRes.ok) {
        const errText = await esRes.text();
        return new Response(`Elasticsearch error: ${errText}`, { status: 500 });
      }

      const result = await esRes.json();
      return Response.json(result.hits.hits.map((hit: any) => hit._source));
    }

    return new Response("Not found", { status: 404 });
  }, { port: Number(config.serve_port) });
}