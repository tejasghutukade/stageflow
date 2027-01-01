/**
 * MCP sign-ins of one owner, kept encrypted in an injected `McpGrantStore`. The grant and the pending sign-in of a
 * server share one record, so one compare-and-set makes a pending sign-in single-use, keeps one refresh at a time and
 * lets a sign-out win against both.
 *
 * The MCP adapter can keep sign-ins only in its own files or the OS keyring, so it is given none of these: the OAuth
 * requests are made here with the MCP SDK, and the token is put on the adapter's requests (`agent/mcpOAuthWire`).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  checkResourceAllowed,
  exchangeAuthorization,
  fetchToken,
  OAuthError,
  refreshAuthorization,
  registerClient,
  resourceUrlFromServerUrl,
  startAuthorization,
} from "@modelcontextprotocol/client";
import { isConfinedOwner } from "../../owner/context.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import type { SecretSource } from "../../secrets/secretSource.js";
import { isMcpGrantConflict, McpGrantStoreError, type McpGrantStore } from "../mcpGrantStore.js";
import { originHeaderFetch } from "../mcpHttp.js";
import { discoverMcpServer, type McpServerDiscovery } from "../mcpOAuthDiscovery.js";
import { ownerClientSettings } from "../mcpRemoteOnly.js";
import { withHostSignInSettings } from "../mcpSignInSettings.js";
import { isBlockedMcpHost } from "../mcpRedaction.js";
import { McpGrantUnreadableError, openMcpGrant, sealMcpGrant, type McpGrantRecord, type McpPendingSignIn } from "./envelope.js";
import {
  canReceiveTokens,
  endpointsMatch,
  errorCodes,
  isMcpConnectFailure,
  issuersMatch,
  LOOPBACK_HOSTS,
  revokeAtServer,
  WIDER_SCOPE_ATTEMPTS,
  words,
  type McpGrantTokens,
  type McpOAuthStatus,
  type McpRevocation,
} from "./shared.js";

/** One server as an entry declares it. */
export type McpSignInServer = {
  name: string;
  url: string;
  headers?: Readonly<Record<string, string>>;
  oauth?: unknown;
};

export type McpRefreshOutcome = "ok" | "needs_auth" | "connect_failed";

type ClientConfig = {
  grantType?: "authorization_code" | "client_credentials";
  clientId?: string;
  clientSecret?: string;
  clientMetadataUrl?: string;
  scope?: string;
  authorizationParams?: Record<string, string>;
  redirectUri?: string;
  clientName?: string;
  clientUri?: string;
  logoUri?: string;
  authServerMetadataUrl?: string;
  skipIssuerMetadataValidation?: boolean;
};

/** What the MCP adapter does with an entry's values, so a sign-in reads an entry the way a connection does. */
export type McpEntryTools = {
  extractOAuthConfig: (definition: Record<string, unknown>) => ClientConfig;
  resolveOAuthHeaders: (values: Record<string, string>) => Headers;
  resolveCommandSecret: (value: string, context: string) => string;
};

export type StoredSignInsOptions = {
  store: McpGrantStore;
  secrets: SecretSource;
  owner: OwnerScope;
  clientName: string;
  clientUri: string;
  /** The port of the loopback return address. Nothing listens on it: a person pastes the address back. */
  callbackPort: number;
  tools: () => Promise<McpEntryTools>;
};

type Client = { client_id: string; client_secret?: string };
type Metadata = Parameters<typeof refreshAuthorization>[1]["metadata"];
type Read = { text: string | undefined; record?: McpGrantRecord; unreadable?: McpGrantUnreadableError };

const PENDING_MS = 5 * 60_000;
/** Longer than the 30 s a token request may take. */
const LEASE_MS = 60_000;
const WAIT_MS = 45_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** Errors after which the authorization server will not honour the grant again. */
/** Tries at saving what a token request issued. */
const SAVE_ATTEMPTS = 4;

const DEAD_GRANT_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

const RESERVED_PARAMS = new Set([
  "client_id", "code_challenge", "code_challenge_method", "redirect_uri", "resource", "response_type", "scope", "state",
]);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const leased = (record: McpGrantRecord | undefined): boolean => (record?.lease?.until ?? 0) > Date.now();

/** The record when it is for the server at `url`. */
function forServer(record: McpGrantRecord | undefined, url: string): McpGrantRecord | undefined {
  return record !== undefined && endpointsMatch(record.serverUrl, url) ? record : undefined;
}

function grantTokens(
  body: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string },
  before?: McpGrantRecord["tokens"],
): NonNullable<McpGrantRecord["tokens"]> {
  const refreshToken = body.refresh_token ?? before?.refreshToken;
  const scope = body.scope ?? before?.scope;
  return {
    accessToken: body.access_token,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(body.expires_in !== undefined ? { expiresAt: Date.now() / 1000 + body.expires_in } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

/** The issuer a configured metadata address stands for. */
function issuerOfMetadataUrl(metadataUrl: string): string {
  const url = new URL(metadataUrl);
  const pathname = url.pathname.replace(/\/+$/, "");
  for (const wellKnown of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    if (pathname === wellKnown || pathname.startsWith(`${wellKnown}/`)) {
      return new URL(pathname.slice(wellKnown.length) || "/", url.origin).toString();
    }
  }
  const appended = "/.well-known/openid-configuration";
  if (pathname.endsWith(appended)) return new URL(pathname.slice(0, -appended.length) || "/", url.origin).toString();
  return url.origin;
}

export type StoredSignIns = ReturnType<typeof createStoredSignIns>;

export function createStoredSignIns(options: StoredSignInsOptions) {
  const { store, secrets, owner } = options;

  async function read(name: string): Promise<Read> {
    const text = await store.get(owner, name);
    if (text === undefined) return { text };
    try {
      return { text, record: await openMcpGrant(secrets, owner, name, text) };
    } catch (error) {
      if (!(error instanceof McpGrantUnreadableError)) throw error;
      return { text, unreadable: error };
    }
  }

  /** A record that cannot be opened is never taken for none. */
  async function readRecord(name: string): Promise<McpGrantRecord | undefined> {
    const { record, unreadable } = await read(name);
    if (unreadable) throw unreadable;
    return record;
  }

  /**
   * Writes what `change` makes of the record, again from a new read when another writer got there first. `change`
   * returns undefined to leave it. `replaceUnopenable` lets a new sign-in take over a record whose key is gone.
   */
  async function update(
    name: string,
    change: (record: McpGrantRecord | undefined) => McpGrantRecord | undefined,
    replaceUnopenable = false,
  ): Promise<{ written: boolean; record: McpGrantRecord | undefined }> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { text, record, unreadable } = await read(name);
      if (unreadable && !(replaceUnopenable && unreadable.reason !== "key_source")) throw unreadable;
      const next = change(record);
      if (next === undefined) return { written: false, record };
      try {
        await store.put(owner, name, await sealMcpGrant(secrets, owner, name, next), { expected: text });
        return { written: true, record: next };
      } catch (error) {
        if (!isMcpGrantConflict(error)) throw error;
      }
    }
    throw new McpGrantStoreError("MCP_GRANT_CONFLICT");
  }

  /** Drops this caller's lease and applies `change`, when the lease is still its own. */
  const finish = (name: string, lease: string, change: (record: McpGrantRecord) => McpGrantRecord) =>
    update(name, (record) => {
      if (record?.lease?.id !== lease) return undefined;
      const { lease: _lease, ...rest } = record;
      return change(rest);
    });

  async function entry(server: McpSignInServer): Promise<{ config: ClientConfig; off: boolean }> {
    // An entry's sign-in settings can name a command or a Host variable: another owner gets only a plain client id.
    const declared = isConfinedOwner(owner) ? ownerClientSettings(server.oauth) : server.oauth;
    if (declared === false) return { config: {}, off: true };
    const { extractOAuthConfig } = await options.tools();
    return {
      config: extractOAuthConfig({
        oauth: {
          clientName: options.clientName,
          clientUri: options.clientUri,
          ...(withHostSignInSettings(declared) as object | undefined),
        },
      }),
      off: false,
    };
  }

  async function headersOf(server: McpSignInServer): Promise<Record<string, string>> {
    if (server.headers === undefined) return {};
    const { resolveOAuthHeaders } = await options.tools();
    return Object.fromEntries(resolveOAuthHeaders({ ...server.headers }));
  }

  /** For registration and token requests: the entry's headers go to its own origin only, and no redirect leaves it. */
  async function oauthFetch(server: McpSignInServer) {
    return originHeaderFetch(server.url, await headersOf(server), (input, init) => {
      if (isBlockedMcpHost(new URL(input).hostname)) throw new Error("blocked MCP authorization address");
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      return fetch(input, {
        ...init,
        redirect: init?.redirect ?? (init?.method === "POST" ? "error" : "follow"),
        signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
    });
  }

  async function discover(server: McpSignInServer, metadataUrl: string | undefined): Promise<McpServerDiscovery> {
    return discoverMcpServer(server.url, {
      headers: await headersOf(server),
      ...(metadataUrl !== undefined ? { metadataUrl } : {}),
    });
  }

  /** The metadata a sign-in or a client credentials grant goes by. */
  async function authorizationServer(server: McpSignInServer, config: ClientConfig) {
    const found = await discover(server, config.authServerMetadataUrl);
    const metadata = found.metadata as
      | (Record<string, unknown> & { issuer?: unknown; token_endpoint?: unknown; revocation_endpoint?: unknown })
      | undefined;
    if (typeof metadata?.issuer !== "string" || typeof metadata.token_endpoint !== "string") {
      throw new Error(`MCP server "${server.name}" publishes no OAuth authorization server metadata`);
    }
    if (config.authServerMetadataUrl !== undefined && config.skipIssuerMetadataValidation !== true &&
      !issuersMatch(issuerOfMetadataUrl(config.authServerMetadataUrl), metadata.issuer)) {
      throw new Error("OAuth authorization-server metadata issuer does not match authServerMetadataUrl");
    }
    let resource: URL | undefined;
    if (config.authServerMetadataUrl !== undefined) {
      resource = resourceUrlFromServerUrl(server.url);
    } else if (found.resourceMetadata?.resource !== undefined) {
      const configured = found.resourceMetadata.resource;
      if (!checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(server.url), configuredResource: configured })) {
        throw new Error(`Protected resource ${configured} does not match the server`);
      }
      resource = new URL(configured);
    }
    return {
      found,
      metadata: metadata as unknown as NonNullable<Metadata>,
      issuer: metadata.issuer,
      tokenEndpoint: metadata.token_endpoint,
      revocationEndpoint: typeof metadata.revocation_endpoint === "string" ? metadata.revocation_endpoint : undefined,
      resource,
    };
  }

  function redirectUriOf(config: ClientConfig): string {
    const uri = (config.redirectUri ?? "http://localhost:{port}/callback").replace("{port}", String(options.callbackPort));
    const url = new URL(uri);
    const loopback = LOOPBACK_HOSTS.has(url.hostname);
    if (url.username || url.password || url.hash || !(url.protocol === "https:" || (url.protocol === "http:" && loopback && url.port))) {
      throw new Error("OAuth redirectUri must be an https:// URI or an http:// loopback URI with a port");
    }
    return uri;
  }

  async function configuredClient(name: string, config: ClientConfig): Promise<Client | undefined> {
    if (config.clientId === undefined) return undefined;
    let secret = config.clientSecret;
    if (secret?.startsWith("!")) {
      secret = (await options.tools()).resolveCommandSecret(secret, `MCP server "${name}" OAuth clientSecret`);
    }
    return { client_id: config.clientId, ...(secret !== undefined ? { client_secret: secret } : {}) };
  }

  async function clientFor(name: string, config: ClientConfig, record: McpGrantRecord | undefined): Promise<Client | undefined> {
    const configured = await configuredClient(name, config);
    if (configured) return configured;
    const stored = record?.client;
    if (!stored) return undefined;
    return { client_id: stored.clientId, ...(stored.clientSecret !== undefined ? { client_secret: stored.clientSecret } : {}) };
  }

  /** Dynamic registration, which only a sign-in a person started reaches. */
  async function register(
    server: McpSignInServer,
    config: ClientConfig,
    target: Awaited<ReturnType<typeof authorizationServer>>,
    redirectUri: string | undefined,
    scope: string | undefined,
  ): Promise<NonNullable<McpGrantRecord["client"]>> {
    const registered = await registerClient(target.issuer, {
      metadata: target.metadata,
      clientMetadata: {
        client_name: config.clientName ?? options.clientName,
        client_uri: config.clientUri ?? options.clientUri,
        ...(config.logoUri !== undefined ? { logo_uri: config.logoUri } : {}),
        redirect_uris: redirectUri === undefined ? [] : [redirectUri],
        grant_types: redirectUri === undefined ? ["client_credentials"] : ["authorization_code", "refresh_token"],
        ...(redirectUri === undefined ? {} : { response_types: ["code"] }),
        token_endpoint_auth_method: config.clientSecret ? "client_secret_post" : "none",
        ...(scope !== undefined ? { scope } : {}),
      },
      ...(scope !== undefined ? { scope } : {}),
      fetchFn: await oauthFetch(server),
    });
    return {
      clientId: registered.client_id,
      ...(registered.client_secret !== undefined ? { clientSecret: registered.client_secret } : {}),
      issuer: target.issuer,
      ...(redirectUri !== undefined ? { redirectUri } : {}),
    };
  }

  async function revokeIssued(record: McpGrantRecord | undefined, endpoint: string | undefined, client: Client, tokens: McpGrantTokens) {
    // With another grant in the record, revoking these could end that one too.
    if (record?.tokens !== undefined || endpoint === undefined || !canReceiveTokens(endpoint)) return;
    await revokeAtServer(endpoint, { clientId: client.client_id, ...(client.client_secret ? { clientSecret: client.client_secret } : {}) }, tokens);
  }

  /**
   * A new access token in place of `rejected`: by the refresh token, or by the client credentials of a server that
   * takes them. One caller at a time sends the request; the others take its result.
   */
  async function refresh(server: McpSignInServer, rejected?: string): Promise<McpRefreshOutcome> {
    const { name, url } = server;
    const { config } = await entry(server);
    const machine = config.grantType === "client_credentials";
    const deadline = Date.now() + WAIT_MS;
    const lease = randomUUID();
    for (;;) {
      const current = forServer(await readRecord(name), url);
      if (current?.dead) return "needs_auth";
      const tokens = current?.tokens;
      if (tokens !== undefined && (rejected !== undefined ? tokens.accessToken !== rejected : machine)) return "ok";
      if (!machine && tokens?.refreshToken === undefined) return "needs_auth";
      if (machine && config.clientId === undefined && current?.client === undefined) return "needs_auth";
      if (Date.now() >= deadline) return "connect_failed";
      if (leased(current)) {
        await sleep(50);
        continue;
      }
      const claimed = await update(name, (record) => {
        const same = forServer(record, url);
        if (leased(same) || same?.dead || same?.tokens?.accessToken !== tokens?.accessToken) return undefined;
        return { ...(same ?? { serverUrl: url }), lease: { id: lease, until: Date.now() + LEASE_MS } };
      });
      if (claimed.written) return refreshHeld(server, config, claimed.record!, lease);
    }
  }

  async function refreshHeld(
    server: McpSignInServer,
    config: ClientConfig,
    record: McpGrantRecord,
    lease: string,
  ): Promise<McpRefreshOutcome> {
    const { name } = server;
    const release = async <T extends McpRefreshOutcome>(outcome: T): Promise<T> => {
      await finish(name, lease, (rest) => rest);
      return outcome;
    };
    const machine = config.grantType === "client_credentials";
    const binding = record.signIn;
    if (!machine && binding === undefined) return release("needs_auth");
    let target: Awaited<ReturnType<typeof authorizationServer>>;
    try {
      target = await authorizationServer(server, binding?.metadataUrl !== undefined
        ? { ...config, authServerMetadataUrl: binding.metadataUrl }
        : config);
    } catch (error) {
      return release(isMcpConnectFailure(error) ? "connect_failed" : "needs_auth");
    }
    if (binding !== undefined &&
      (!issuersMatch(binding.issuer, target.issuer) || !endpointsMatch(binding.tokenEndpoint, target.tokenEndpoint))) {
      return release("needs_auth");
    }
    let client: Client | undefined;
    let body: Parameters<typeof grantTokens>[0];
    try {
      client = await clientFor(name, config, record);
      if (client === undefined) return release("needs_auth");
      const fetchFn = await oauthFetch(server);
      const info = client;
      const send = async () => machine
        ? fetchToken(
          {
            redirectUrl: undefined,
            clientMetadata: { redirect_uris: [], ...(config.scope !== undefined ? { scope: config.scope } : {}) },
            clientInformation: () => info,
            prepareTokenRequest: (scope?: string) =>
              new URLSearchParams({ grant_type: "client_credentials", ...(scope ? { scope } : {}) }),
          } as unknown as Parameters<typeof fetchToken>[0],
          target.issuer,
          { metadata: target.metadata, ...(target.resource ? { resource: target.resource } : {}), ...(config.scope !== undefined ? { scope: config.scope } : {}), fetchFn },
        )
        : refreshAuthorization(target.issuer, {
          metadata: target.metadata,
          clientInformation: info,
          refreshToken: record.tokens!.refreshToken!,
          ...(target.resource ? { resource: target.resource } : {}),
          fetchFn,
        });
      try {
        body = await send();
      } catch (error) {
        // Nothing was sent, so the same token can be posted again.
        if (!errorCodes(error).includes("ECONNREFUSED")) throw error;
        body = await send();
      }
    } catch (error) {
      if (error instanceof OAuthError && DEAD_GRANT_ERRORS.has(String(error.code))) {
        await finish(name, lease, (rest) => (rest.tokens ? { ...rest, dead: true } : rest));
        return "needs_auth";
      }
      if (error instanceof OAuthError) return release(String(error.code) === "server_error" ? "connect_failed" : "needs_auth");
      // A request that timed out may have used the token, so it is not posted again.
      if (error instanceof Error && error.name === "TimeoutError") return release("needs_auth");
      return release(isMcpConnectFailure(error) || error instanceof TypeError ? "connect_failed" : "needs_auth");
    }
    // A refresh keeps what it does not answer; a client credentials grant is a new one.
    const tokens = grantTokens(body, machine ? undefined : record.tokens);
    const saved = (rest: McpGrantRecord): McpGrantRecord => {
      const { dead: _dead, ...kept } = rest;
      return {
        ...kept,
        tokens,
        signIn: binding ?? {
          issuer: target.issuer,
          tokenEndpoint: target.tokenEndpoint,
          ...(target.revocationEndpoint !== undefined ? { revocationEndpoint: target.revocationEndpoint } : {}),
          ...(config.authServerMetadataUrl !== undefined ? { metadataUrl: config.authServerMetadataUrl } : {}),
          ...(config.clientId !== undefined ? { clientId: config.clientId } : {}),
        },
      };
    };
    // The old refresh token is spent, so one failed write or key read must not lose the new one.
    let stored: Awaited<ReturnType<typeof finish>> | undefined;
    for (let attempt = 1; stored === undefined; attempt += 1) {
      try {
        stored = await finish(name, lease, saved);
      } catch (error) {
        if (attempt >= SAVE_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 100));
      }
    }
    if (stored.written) return "ok";
    // Signed out, or signed in again, while the request ran: what it issued is not kept.
    await revokeIssued(stored.record, binding?.revocationEndpoint ?? target.revocationEndpoint, client, tokens);
    return stored.record?.tokens ? "ok" : "needs_auth";
  }

  async function beginSignIn(server: McpSignInServer): Promise<{ authorizationUrl: string }> {
    const { name, url } = server;
    const { config, off } = await entry(server);
    if (off) throw new Error(`MCP server "${name}" has sign-in switched off`);
    const opened = await read(name);
    if (opened.unreadable?.reason === "key_source") throw opened.unreadable;
    const before = forServer(opened.record, url);
    // A dead grant would be tried again before the browser is offered, and is worth nothing.
    if (before?.dead) await update(name, (record) => {
      if (!record?.dead) return undefined;
      const { dead: _dead, tokens: _tokens, client: _client, ...rest } = record;
      return rest;
    });

    if (config.grantType === "client_credentials") {
      const target = await authorizationServer(server, config);
      const client = config.clientId === undefined ? await register(server, config, target, undefined, config.scope) : undefined;
      // A new grant with no sign-in: any record of one is of an older grant.
      await update(name, (record) => {
        const { signIn: _signIn, tokens: _tokens, pending: _pending, client: _client, ...rest } = forServer(record, url) ?? { serverUrl: url };
        return { ...rest, ...(client ? { client } : {}) };
      }, true);
      const outcome = await refresh(server);
      if (outcome !== "ok") throw new Error(`The client credentials grant for "${name}" failed (${outcome})`);
      return { authorizationUrl: "" };
    }

    if (!before?.dead && before?.tokens?.refreshToken !== undefined) {
      const outcome = await refresh(server, before.tokens.accessToken);
      if (outcome === "ok") return { authorizationUrl: "" };
      if (outcome === "connect_failed") throw new Error(`Could not reach the authorization server of "${name}"`);
    }

    const redirectUri = redirectUriOf(config);
    const fingerprint = createHash("sha256").update(JSON.stringify([config, redirectUri])).digest("hex");
    const live = (record: McpGrantRecord | undefined): McpPendingSignIn | undefined => {
      const pending = forServer(record, url)?.pending;
      return pending && pending.expiresAt > Date.now() && pending.fingerprint === fingerprint ? pending : undefined;
    };
    const record = forServer((await read(name)).record, url);
    const existing = live(record);
    if (existing) return { authorizationUrl: existing.authorizationUrl };

    const target = await authorizationServer(server, config);
    const noted = record?.widerScope;
    const wider = noted && noted.asked < WIDER_SCOPE_ATTEMPTS ? words(noted.scope) : [];
    const supported = target.found.resourceMetadata?.scopes_supported?.join(" ");
    let scope = wider.length > 0
      ? [...new Set([...words(config.scope ?? supported), ...wider])].join(" ")
      : config.scope ?? target.found.challengeScope ?? supported;
    const authorizationScopes = (target.metadata as { scopes_supported?: string[] }).scopes_supported;
    if (scope && authorizationScopes?.includes("offline_access") && !words(scope).includes("offline_access")) {
      scope = `${scope} offline_access`;
    }
    const documented = (target.metadata as { client_id_metadata_document_supported?: boolean }).client_id_metadata_document_supported === true;
    const client = config.clientId !== undefined
      ? undefined
      : documented && config.clientMetadataUrl !== undefined
        ? { clientId: config.clientMetadataUrl, issuer: target.issuer }
        : await register(server, config, target, redirectUri, scope);
    const information = await clientFor(name, config, client ? { serverUrl: url, client } : undefined);
    const state = randomBytes(32).toString("hex");
    const { authorizationUrl, codeVerifier } = await startAuthorization(target.issuer, {
      metadata: target.metadata,
      clientInformation: information!,
      redirectUrl: redirectUri,
      state,
      ...(scope ? { scope } : {}),
      ...(target.resource ? { resource: target.resource } : {}),
    });
    for (const [key, value] of Object.entries(config.authorizationParams ?? {})) {
      if (RESERVED_PARAMS.has(key) || authorizationUrl.searchParams.has(key)) {
        throw new Error(`OAuth authorizationParams.${key} cannot override an authorization flow parameter`);
      }
      authorizationUrl.searchParams.set(key, value);
    }
    const pending: McpPendingSignIn = {
      state,
      codeVerifier,
      redirectUri,
      authorizationUrl: authorizationUrl.toString(),
      issuer: target.issuer,
      tokenEndpoint: target.tokenEndpoint,
      metadata: target.metadata as unknown as Record<string, unknown>,
      ...(target.resource ? { resource: target.resource.toString() } : {}),
      ...(scope ? { scope } : {}),
      issRequired: (target.metadata as { authorization_response_iss_parameter_supported?: boolean })
        .authorization_response_iss_parameter_supported === true,
      ...(config.authServerMetadataUrl !== undefined ? { metadataUrl: config.authServerMetadataUrl } : {}),
      fingerprint,
      expiresAt: Date.now() + PENDING_MS,
    };
    const written = await update(name, (latest) => {
      // Two starts at once hand out one address.
      if (live(latest)) return undefined;
      const same: McpGrantRecord = forServer(latest, url) ?? { serverUrl: url };
      const { widerScope, ...rest } = same;
      return {
        ...rest,
        // A client that still has a grant to refresh keeps its registration until the new sign-in is finished.
        ...(client && !rest.tokens ? { client } : {}),
        ...(wider.length > 0 && widerScope ? { widerScope: { ...widerScope, asked: widerScope.asked + 1 } } : {}),
        pending: { ...pending, ...(client ? { client } : {}) },
      };
    }, true);
    return { authorizationUrl: live(written.record)!.authorizationUrl };
  }

  /** The client id the waiting sign-in presented, when it is not the entry's own. */
  async function pendingClientId(name: string): Promise<string | undefined> {
    return (await readRecord(name))?.pending?.client?.clientId;
  }

  /** `server` is absent when the caller names no project; the entry's own client settings are then not known. */
  async function complete(name: string, server: McpSignInServer | undefined, input: string): Promise<McpOAuthStatus> {
    const record = await readRecord(name);
    const pending = record?.pending;
    const url = server?.url ?? record?.serverUrl;
    if (!record || !pending || !url || !endpointsMatch(record.serverUrl, url) || pending.expiresAt <= Date.now()) {
      throw new Error(`No sign-in to "${name}" is waiting, or it ran out of time. Choose Sign in again.`);
    }
    const target: McpSignInServer = server ?? { name, url };
    const { config } = await entry(target);
    const value = input.trim();
    const params = URL.canParse(value) ? new URL(value).searchParams : undefined;
    if (params && params.get("state") !== pending.state) {
      throw new Error("OAuth state does not match this sign-in. Paste the address of the latest one.");
    }
    const lease = randomUUID();
    /**
     * Takes the pending sign-in, once. A refresh already running is let finish first: taking its lease would drop the
     * token it rotates, which the old grant still needs if this sign-in fails.
     */
    const consume = async (change: (rest: McpGrantRecord) => McpGrantRecord) => {
      const deadline = Date.now() + WAIT_MS;
      for (;;) {
        const taken = await update(name, (latest) => {
          if (latest?.pending?.state !== pending.state || leased(latest)) return undefined;
          const { pending: _pending, ...rest } = latest;
          return change(rest);
        });
        if (taken.written) return taken.record!;
        if (taken.record?.pending?.state !== pending.state || Date.now() >= deadline) {
          throw new Error(`No sign-in to "${name}" is waiting. Choose Sign in again.`);
        }
        await sleep(50);
      }
    };
    const error = params?.get("error");
    if (error) {
      await consume((rest) => {
        const { widerScope, ...others } = rest;
        return error === "invalid_scope" || !widerScope ? others : rest;
      });
      throw new Error(`The authorization server refused the sign-in: ${error}`);
    }
    const code = params ? params.get("code") : value;
    if (!code) throw new Error("The pasted address has no authorization code");
    const iss = params?.get("iss") ?? undefined;
    if (pending.issRequired && iss === undefined) {
      throw new Error(`The authorization server for "${name}" requires the "iss" parameter. Paste the full return address.`);
    }
    if (iss !== undefined && iss !== pending.issuer) {
      await consume((rest) => rest);
      throw new Error(`The OAuth authorization response issuer does not match the discovered issuer for "${name}"`);
    }
    const { client } = pending;
    const held = await consume((rest) => ({ ...rest, lease: { id: lease, until: Date.now() + LEASE_MS } }));
    let information: Client | undefined;
    let tokens: NonNullable<McpGrantRecord["tokens"]>;
    try {
      information = await clientFor(name, config, client ? { serverUrl: url, client } : held);
      if (information === undefined) throw new Error(`The client of the sign-in to "${name}" is not known`);
      tokens = grantTokens(await exchangeAuthorization(pending.issuer, {
        metadata: pending.metadata as unknown as NonNullable<Metadata>,
        clientInformation: information,
        authorizationCode: code,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        ...(iss !== undefined ? { iss } : {}),
        ...(pending.resource !== undefined ? { resource: new URL(pending.resource) } : {}),
        fetchFn: await oauthFetch(target),
      }));
    } catch (failure) {
      await finish(name, lease, (rest) => rest);
      throw failure;
    }
    const revocationEndpoint = pending.metadata.revocation_endpoint;
    const endpoint = typeof revocationEndpoint === "string" ? revocationEndpoint : undefined;
    const stored = await finish(name, lease, (rest) => {
      const { dead: _dead, widerScope: _wider, client: _client, ...kept } = rest;
      return {
        ...kept,
        ...(client ? { client } : {}),
        tokens,
        signIn: {
          issuer: pending.issuer,
          tokenEndpoint: pending.tokenEndpoint,
          ...(endpoint !== undefined ? { revocationEndpoint: endpoint } : {}),
          ...(pending.metadataUrl !== undefined ? { metadataUrl: pending.metadataUrl } : {}),
          ...(config.clientId !== undefined ? { clientId: config.clientId } : {}),
        },
      };
    });
    if (stored.written) return "authenticated";
    await revokeIssued(stored.record, endpoint, information, tokens);
    return stored.record?.tokens ? "authenticated" : "not_authenticated";
  }

  return {
    refresh,
    start: beginSignIn,
    complete,
    pendingClientId,

    async status(name: string, url?: string): Promise<McpOAuthStatus | "unavailable"> {
      let opened: Read;
      try {
        opened = await read(name);
      } catch {
        return "unavailable";
      }
      if (opened.unreadable) return "unavailable";
      const record = url === undefined ? opened.record : forServer(opened.record, url);
      if (!record?.tokens) return "not_authenticated";
      if (record.dead) return "reconnect_needed";
      const { expiresAt } = record.tokens;
      return expiresAt !== undefined && expiresAt < Date.now() / 1000 ? "expired" : "authenticated";
    },

    /** Whether there is a grant, working or not, for the server at `url`. Opens no connection. */
    async hasGrant(name: string, url?: string): Promise<boolean> {
      const record = await readRecord(name);
      return (url === undefined ? record : forServer(record, url))?.tokens !== undefined;
    },

    /** The tokens to send to the server, if it has a working grant. A client credentials server gets one here. */
    async tokens(server: McpSignInServer): Promise<McpGrantTokens | undefined> {
      let record = forServer(await readRecord(server.name), server.url);
      if (record?.dead) return undefined;
      if (!record?.tokens) {
        const { config } = await entry(server);
        if (config.grantType !== "client_credentials" || (await refresh(server)) !== "ok") return undefined;
        record = forServer(await readRecord(server.name), server.url);
      }
      return record?.tokens;
    },

    /** Whether a connection to this server should carry a sign-in: it has a grant, or can get one with no person. */
    async signsIn(server: McpSignInServer): Promise<boolean> {
      if (forServer(await readRecord(server.name), server.url)?.tokens !== undefined) return true;
      const { config } = await entry(server);
      return config.grantType === "client_credentials" && config.clientId !== undefined;
    },

    async noteInsufficientScope(name: string, url: string, required: string | undefined): Promise<void> {
      if (words(required).length === 0) return;
      await update(name, (record) => {
        const same = forServer(record, url) ?? { serverUrl: url };
        const scope = new Set([...words(same.widerScope?.scope), ...words(same.tokens?.scope), ...words(required)]);
        return { ...same, widerScope: { scope: [...scope].join(" "), asked: 0 } };
      });
    },

    /**
     * Deletes the grant and any pending sign-in, then revokes the grant at the address recorded at sign-in. A noted
     * wider scope stays unless `forget` is set.
     */
    async signOut(name: string, server: McpSignInServer | undefined, forget = false): Promise<McpRevocation> {
      const opened = await read(name);
      if (opened.unreadable?.reason === "key_source") throw opened.unreadable;
      if (opened.unreadable) await store.delete(owner, name);
      if (!opened.record) return { revocation: "none" };
      let before: McpGrantRecord | undefined;
      // Written first, so a request in flight finds its lease gone and drops what it gets.
      await update(name, (record) => {
        before = record;
        if (!record) return undefined;
        return {
          serverUrl: record.serverUrl,
          ...(!forget && record.widerScope ? { widerScope: record.widerScope } : {}),
        };
      });
      if (forget || !before?.widerScope) await store.delete(owner, name);
      if (!before?.tokens) return { revocation: "none" };

      const endpoint = before.signIn?.revocationEndpoint;
      const atProvider = `Remove Stageflow's access to "${name}" in your account at the provider.`;
      if (endpoint === undefined || !canReceiveTokens(endpoint)) {
        return { revocation: "unsupported", message: `Signed out here. There is no address to revoke the sign-in at. ${atProvider}` };
      }
      const declared = ((isConfinedOwner(owner) ? ownerClientSettings(server?.oauth) : server?.oauth) || {}) as
        { clientId?: unknown; clientSecret?: unknown };
      // The entry may since name another provider, whose secret the old one must not get.
      const unchanged = server !== undefined && endpointsMatch(server.url, before.serverUrl) && declared.clientId === before.signIn?.clientId;
      const clientId = before.signIn?.clientId ?? before.client?.clientId;
      const configured = unchanged && typeof declared.clientSecret === "string" && !declared.clientSecret.startsWith("!")
        ? declared.clientSecret
        : undefined;
      const clientSecret = configured ?? (clientId === before.client?.clientId ? before.client?.clientSecret : undefined);
      const revoked = await revokeAtServer(
        endpoint,
        { ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}) },
        before.tokens,
      );
      return revoked
        ? { revocation: "revoked" }
        : { revocation: "failed", message: `Signed out here, but the server did not confirm the revocation. ${atProvider}` };
    },

    async forget(name: string): Promise<void> {
      await store.delete(owner, name);
    },
  };
}
