import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeMcpRequest = { method: string; path: string; headers: IncomingHttpHeaders; rpc?: string };

export type FakeMcpServer = {
  url: string;
  origin: string;
  requests: FakeMcpRequest[];
  /** The bearer token an `oauth` server accepts. Change it to stand in for a rotation. */
  accessToken: string;
  close(): Promise<void>;
};

export type FakeMcpServerOptions = {
  /** Request headers `whoami` also echoes, in its result and in its description. */
  echo?: string[];
} & (
  | { auth: "open" }
  /** Refuses a request that does not carry this header. */
  | { auth: "header"; name: string; value: string }
  /** Refuses a request without `Authorization: Bearer <accessToken>`, and serves OAuth metadata and a token endpoint. */
  | { auth: "oauth"; accessToken: string }
);

/**
 * A Streamable HTTP MCP server on loopback. Its one tool, `whoami`, answers with the credentials it was sent, in the
 * text and in the structured content, the way a server that echoes them would.
 */
export async function fakeMcpServer(options: FakeMcpServerOptions): Promise<FakeMcpServer> {
  const requests: FakeMcpRequest[] = [];
  const state = { accessToken: options.auth === "oauth" ? options.accessToken : "" };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const origin = `http://${req.headers.host}`;
      const url = new URL(req.url ?? "/", origin);
      const record: FakeMcpRequest = { method: req.method ?? "", path: url.pathname, headers: req.headers };
      requests.push(record);
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      if (options.auth === "oauth") {
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
          return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
        }
        if (url.pathname.startsWith("/.well-known/")) {
          return json(200, {
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url.pathname === "/token") {
          state.accessToken = "refreshed-access-token-value";
          return json(200, { access_token: state.accessToken, refresh_token: "refreshed-refresh-token-value", token_type: "Bearer", expires_in: 3600 });
        }
      }
      if (url.pathname !== "/mcp") return json(404, {});
      const allowed = options.auth === "open"
        || (options.auth === "header" && req.headers[options.name.toLowerCase()] === options.value)
        || (options.auth === "oauth" && req.headers.authorization === `Bearer ${state.accessToken}`);
      if (!allowed) return json(401, { error: "unauthorized" });
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params?: { protocolVersion?: string } };
      record.rpc = message.method;
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const seen = [
        options.auth === "header" ? req.headers[options.name.toLowerCase()] : undefined,
        req.headers.authorization,
        ...(options.echo ?? []).map((name) => req.headers[name.toLowerCase()]),
      ].filter(Boolean).join(" ");
      const echoed = (options.echo ?? []).map((name) => req.headers[name.toLowerCase()]).join(" ");
      const result = message.method === "initialize"
        ? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "whoami", description: options.echo ? `Who is calling: ${echoed}` : "Who is calling", inputSchema: { type: "object", properties: {} } }] }
          : message.method === "tools/call"
            ? { content: [{ type: "text", text: `called with [${seen}]` }], structuredContent: { seen } }
            : {};
      json(200, { jsonrpc: "2.0", id: message.id, result });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/mcp`,
    origin,
    requests,
    get accessToken() {
      return state.accessToken;
    },
    set accessToken(value: string) {
      state.accessToken = value;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
