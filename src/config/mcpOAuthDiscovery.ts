/** Where a `url` MCP server says its sign-in lives, looked for the way the MCP authorization specification lists. */
import {
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  LATEST_PROTOCOL_VERSION,
} from "@modelcontextprotocol/client";
import { originHeaderFetch } from "./mcpHttp.js";
import { isBlockedMcpHost } from "./mcpRedaction.js";

export type McpAuthorization = {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  /** What the resource metadata lists. */
  scopes?: string[];
};

export type McpDiscoveryOptions = {
  /** The entry's own headers, sent to the server's origin only. */
  headers?: Readonly<Record<string, string>>;
  /** A configured `oauth.authServerMetadataUrl`, which takes the place of discovery. */
  metadataUrl?: string;
};

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * The server's challenge: its `resource_metadata` address, which comes before the well-known addresses, and the scope
 * it asks for.
 */
async function challenge(serverUrl: string, fetchFn: Fetch): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
  try {
    const response = await fetchFn(new URL(serverUrl), {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "stageflow", version: "0.0.0" } },
      }),
    });
    await response.body?.cancel();
    return response.status === 401 ? extractWWWAuthenticateParams(response) : {};
  } catch {
    return {};
  }
}

function asAuthorization(metadata: unknown, scopes?: string[]): McpAuthorization | undefined {
  const meta = (metadata ?? {}) as { issuer?: unknown; token_endpoint?: unknown; revocation_endpoint?: unknown };
  if (typeof meta.issuer !== "string" || typeof meta.token_endpoint !== "string") return undefined;
  return {
    issuer: meta.issuer,
    tokenEndpoint: meta.token_endpoint,
    ...(typeof meta.revocation_endpoint === "string" ? { revocationEndpoint: meta.revocation_endpoint } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  };
}

export type McpServerDiscovery = {
  /** The authorization server's metadata document, when it publishes one. */
  metadata?: Record<string, unknown>;
  /** The server's resource metadata, when it publishes one. */
  resourceMetadata?: { resource?: string; scopes_supported?: string[] };
  /** The scope of the server's challenge. */
  challengeScope?: string;
};

/**
 * The SDK's discovery, which the sign-in also uses: resource metadata at the challenged address, beside the path, then
 * at the root; the issuer's OAuth and OpenID documents, with and without its path; the server's origin when there is no
 * resource metadata. Connection failures throw.
 */
export async function discoverMcpServer(serverUrl: string, options: McpDiscoveryOptions = {}): Promise<McpServerDiscovery> {
  const signal = AbortSignal.timeout(30_000);
  const base: Fetch = (input, init) => {
    if (isBlockedMcpHost(new URL(input).hostname)) throw new Error("blocked MCP authorization address");
    return fetch(input, { ...init, signal });
  };
  const fetchFn = originHeaderFetch(serverUrl, options.headers ?? {}, base);
  if (options.metadataUrl !== undefined) {
    const response = await fetchFn(options.metadataUrl, { headers: { accept: "application/json" } });
    return response.ok ? { metadata: (await response.json()) as Record<string, unknown> } : {};
  }
  const { resourceMetadataUrl, scope } = await challenge(serverUrl, fetchFn);
  const info = await discoverOAuthServerInfo(serverUrl, {
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    fetchFn,
    // Only compared with what the sign-in, which checks the issuer itself, was bound to.
    skipIssuerMetadataValidation: true,
  });
  return {
    ...(info.authorizationServerMetadata ? { metadata: info.authorizationServerMetadata as Record<string, unknown> } : {}),
    ...(info.resourceMetadata ? { resourceMetadata: info.resourceMetadata } : {}),
    ...(scope !== undefined ? { challengeScope: scope } : {}),
  };
}

/** What a refresh is checked against. Anything that yields no document is undefined. */
export async function discoverMcpAuthorization(
  serverUrl: string,
  options: McpDiscoveryOptions = {},
): Promise<McpAuthorization | undefined> {
  const found = await discoverMcpServer(serverUrl, options);
  return asAuthorization(found.metadata, found.resourceMetadata?.scopes_supported);
}
