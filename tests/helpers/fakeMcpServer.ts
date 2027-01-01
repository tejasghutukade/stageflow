import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeMcpRequest = { method: string; path: string; headers: IncomingHttpHeaders; rpc?: string; body?: string };

/** How the authorization server of an `oauth` server behaves. Change it between calls. */
export type FakeAuthBehaviour = {
  /**
   * Where the metadata is. `path`: resource metadata beside the MCP path. `root-prm`: resource metadata at the root
   * only. `issuer-path`: an issuer with a path. `no-prm`: no resource metadata.
   */
  layout: "path" | "root-prm" | "issuer-path" | "no-prm";
  /** What a refresh answers. */
  refresh: "ok" | "invalid_grant" | "invalid_client" | "invalid_request";
  refreshDelayMs: number;
  /** How long a code exchange takes. */
  exchangeDelayMs?: number;
  /** Whether the metadata names a revocation endpoint. */
  revocation: boolean;
  /** A `tools/call` is refused for lack of this scope. */
  needsScope?: string;
  /** The token endpoint the metadata names, in place of this server's own. */
  tokenEndpoint?: string;
  /** The revocation endpoint the metadata names, in place of this server's own. */
  revocationEndpoint?: string;
  /** How dynamic registration goes. `none`: the metadata names no endpoint. */
  registration?: "ok" | "none" | "rejected";
  /** Whether the metadata says a client id metadata document is taken. */
  clientMetadataDocuments?: boolean;
  /** The token endpoint auth methods the metadata lists. Default: `none` only. */
  authMethods?: string[];
};

export type FakeMcpServer = {
  url: string;
  origin: string;
  requests: FakeMcpRequest[];
  /** The bearer token an `oauth` server accepts. Change it to stand in for a rotation. */
  accessToken: string;
  auth: FakeAuthBehaviour;
  /** When set, every MCP request is answered with a 307 to this address. */
  redirectTo?: string;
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
  | { auth: "oauth"; accessToken: string; refreshToken?: string }
);

/**
 * A Streamable HTTP MCP server on loopback. Its one tool, `whoami`, answers with the credentials it was sent, in the
 * text and in the structured content, the way a server that echoes them would.
 */
export async function fakeMcpServer(options: FakeMcpServerOptions): Promise<FakeMcpServer> {
  const requests: FakeMcpRequest[] = [];
  const state = { accessToken: options.auth === "oauth" ? options.accessToken : "", refreshes: 0 };
  const behaviour: FakeAuthBehaviour = { layout: "path", refresh: "ok", refreshDelayMs: 0, revocation: true };
  const control: { redirectTo?: string } = {};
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
      const body = Buffer.concat(chunks).toString("utf8");
      record.body = body;
      if (options.auth === "oauth") {
        const issuer = behaviour.layout === "issuer-path" ? `${origin}/tenant` : origin;
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
          const atRoot = url.pathname === "/.well-known/oauth-protected-resource";
          if (behaviour.layout === "no-prm" || (behaviour.layout === "root-prm" && !atRoot)) return json(404, {});
          return json(200, { resource: `${origin}/mcp`, authorization_servers: [issuer] });
        }
        if (url.pathname.startsWith("/.well-known/")) {
          if (behaviour.layout === "issuer-path" && url.pathname !== "/.well-known/oauth-authorization-server/tenant") {
            return json(404, {});
          }
          return json(200, {
            issuer,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: behaviour.tokenEndpoint ?? `${origin}/token`,
            ...(behaviour.registration === "none" ? {} : { registration_endpoint: `${origin}/register` }),
            ...(behaviour.clientMetadataDocuments ? { client_id_metadata_document_supported: true } : {}),
            ...(behaviour.revocation ? { revocation_endpoint: behaviour.revocationEndpoint ?? `${origin}/revoke` } : {}),
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: behaviour.authMethods ?? ["none"],
          });
        }
        if (url.pathname === "/register") {
          if (behaviour.registration === "rejected") return json(403, { error: "access_denied" });
          return json(201, { ...JSON.parse(body), client_id: "fake-client" });
        }
        if (url.pathname === "/revoke") return json(200, {});
        if (url.pathname === "/token") {
          const form = new URLSearchParams(body);
          if (form.get("grant_type") !== "refresh_token") {
            const issue = () => json(200, { access_token: state.accessToken, refresh_token: options.refreshToken ?? "first-refresh-token-value", token_type: "Bearer", expires_in: 3600, scope: "read" });
            if (behaviour.exchangeDelayMs) return void setTimeout(issue, behaviour.exchangeDelayMs);
            return issue();
          }
          const answer = () => {
            if (behaviour.refresh !== "ok") return json(400, { error: behaviour.refresh });
            state.refreshes += 1;
            state.accessToken = "refreshed-access-token-value";
            json(200, { access_token: state.accessToken, refresh_token: "refreshed-refresh-token-value", token_type: "Bearer", expires_in: 3600 });
          };
          if (behaviour.refreshDelayMs > 0) return void setTimeout(answer, behaviour.refreshDelayMs);
          return answer();
        }
      }
      if (control.redirectTo !== undefined && url.pathname === "/mcp") {
        res.writeHead(307, { location: control.redirectTo }).end();
        return;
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
      const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
      record.rpc = message.method;
      if (message.method === "tools/call" && behaviour.needsScope !== undefined) {
        return json(403, { error: "insufficient_scope" }, {
          "www-authenticate": `Bearer error="insufficient_scope", scope="${behaviour.needsScope}"`,
        });
      }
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
    auth: behaviour,
    get redirectTo() {
      return control.redirectTo;
    },
    set redirectTo(value: string | undefined) {
      control.redirectTo = value;
    },
    get accessToken() {
      return state.accessToken;
    },
    set accessToken(value: string) {
      state.accessToken = value;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
