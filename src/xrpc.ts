import { AppConfig } from "../src/config.ts";
import { serve } from "https://deno.land/std/http/server.ts";

export function setupXRPCServer(config: AppConfig) {
  serve(async (req) => {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    if (url.pathname === "/xrpc/com.example.prototypeESQuery") {
      let esQuery: any;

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
        const queryParam = url.searchParams.get("q");
        if (!queryParam) {
          return new Response("Missing 'q'", {
            status: 400,
            headers: corsHeaders(),
          });
        }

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

      const esRes = await fetch(`${config.es_url}/${config.index_name}/_search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(esQuery),
      });

      if (!esRes.ok) {
        const errText = await esRes.text();
        return new Response(`Elasticsearch error: ${errText}`, {
          status: 500,
          headers: corsHeaders(),
        });
      }

      const result = await esRes.json();
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: {
          ...corsHeaders(),
          "Content-Type": "application/json",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: corsHeaders() });
  }, { port: Number(config.serve_port) });
}

function corsHeaders(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}