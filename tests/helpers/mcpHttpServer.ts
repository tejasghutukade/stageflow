import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export type McpHttpServer = {
  url: string;
  /** Headers of every request received. */
  requests: IncomingHttpHeaders[];
  /** JSON-RPC methods received, in order. */
  methods: string[];
  close(): Promise<void>;
};

/** A Streamable HTTP MCP server on loopback that lists `tools`, or answers every request 401. */
export async function mcpHttpServer(options: { tools?: string[]; annotations?: Record<string, object>; unauthorized?: boolean } = {}): Promise<McpHttpServer> {
  const requests: IncomingHttpHeaders[] = [];
  const methods: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      requests.push(req.headers);
      if (options.unauthorized) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== "POST" || !req.url?.startsWith("/mcp")) {
        res.writeHead(req.method === "POST" ? 404 : 405).end();
        return;
      }
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params?: { protocolVersion?: string } };
      methods.push(message.method);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result = message.method === "initialize"
        ? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : message.method === "tools/list"
          ? { tools: (options.tools ?? ["ping"]).map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: options.annotations?.[name] })) }
          : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    requests,
    methods,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
