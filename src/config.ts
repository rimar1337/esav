export interface AppConfig {
  jetstream_url: string;
  es_url: string;
  record_types: string[];
  index_name: string;
  serve_port: string;
  index_fields: Record<
    string,
    Record<
      string,
      {
        id: string;
        type: "text" | "keyword";
      }
    >
  >;
}

export async function readConfig(path: string): Promise<AppConfig> {
  const text = await Deno.readTextFile(path);
  return JSON.parse(text);
}