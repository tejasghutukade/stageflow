/**
 * What the MCP adapter may do with sign-ins while it connects and calls for an agent or stage, where no person is
 * asking. The adapter registers a client and refreshes without a lock on its own, and offers no option for either, so
 * the rules are applied to the requests it makes (see `mcpWireStrip`, which passes them here).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { UnauthorizedError } from "@modelcontextprotocol/client";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  findMcpGrantForRefresh,
  insufficientScopeMessage,
  mcpReconnectNeeded,
  noteMcpInsufficientScope,
  reconnectNeededMessage,
  refreshMcpGrantOnce,
  refreshStoredMcpGrant,
  storedMcpTokens,
  type McpSignInServer,
} from "../config/mcpOAuth.js";
import { runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";

type Fetch = typeof globalThis.fetch;

export type McpSessionSignIns = {
  owner: OwnerScope;
  /** The session's `url` servers, by the names their sign-ins are kept under. */
  servers: readonly { name: string; url: string }[];
  /**
   * Sign-ins from a grant store, by the placeholder that stands in the adapter's entry for each: the adapter is given
   * no token, and the token is put on its requests here.
   */
  stored?: ReadonlyMap<string, McpSignInServer>;
  /** The url servers, by declared name, that answered `401`. Filled as the session runs. */
  refused?: { readonly urls: ReadonlyMap<string, string>; readonly names: Set<string> };
};

const PLACEHOLDER_SCHEME = "stageflow-sign-in:";

/** What stands for a server's token in the entry the adapter gets. */
export function mcpSignInPlaceholder(owner: OwnerScope, name: string): string {
  return `Bearer ${PLACEHOLDER_SCHEME}${createHash("sha256").update(`${owner.id}\0${name}`, "utf8").digest("hex").slice(0, 32)}`;
}

const unattended = new AsyncLocalStorage<McpSessionSignIns>();

const sameUrl = (left: string, right: string): boolean => URL.canParse(left) && new URL(left).href === new URL(right).href;

const sameOrigin = (left: string, right: string): boolean =>
  URL.canParse(left) && new URL(left).origin === new URL(right).origin;

/** An insufficient scope is noted, and the adapter gets an answer it does not try to authorize again for. */
async function wider(
  session: McpSessionSignIns,
  server: { name: string; url: string },
  response: Response,
): Promise<Response | undefined> {
  const challenge = response.headers.get("www-authenticate") ?? "";
  if (response.status !== 403 || !/error="?insufficient_scope/.test(challenge)) return undefined;
  await response.body?.cancel();
  await runWithOwner(session.owner, () =>
    noteMcpInsufficientScope(server.name, server.url, /scope="([^"]*)"/.exec(challenge)?.[1]));
  return new Response(insufficientScopeMessage(server.name), { status: 403, headers: { "content-type": "text/plain" } });
}

/** A request that carries a placeholder, sent with the server's token to the server's origin and no other. */
async function sendSignedIn(
  session: McpSessionSignIns,
  server: McpSignInServer,
  send: Fetch,
  input: Parameters<Fetch>[0],
  init: RequestInit | undefined,
  headers: Headers,
): Promise<Response> {
  // Outside the session, so that the sign-in's own requests are not taken for the adapter's.
  const signIn = <T>(call: () => Promise<T>): Promise<T> => unattended.exit(() => runWithOwner(session.owner, call));
  const url = input instanceof Request ? input.url : String(input);
  const token = sameOrigin(url, server.url) ? (await signIn(() => storedMcpTokens(server)))?.accessToken : undefined;
  const carrying = (value: string | undefined): RequestInit => {
    const sent = new Headers(headers);
    if (value === undefined) sent.delete("authorization");
    else sent.set("authorization", `Bearer ${value}`);
    return { ...init, headers: sent };
  };
  let response = await send(input, carrying(token));
  if (response.status === 401 && token !== undefined && (await signIn(() => refreshStoredMcpGrant(server, token))) === "ok") {
    const next = (await signIn(() => storedMcpTokens(server)))?.accessToken;
    await response.body?.cancel();
    response = await send(input, carrying(next));
  }
  if (response.status === 401) session.refused?.names.add(server.name);
  return (await wider(session, server, response)) ?? response;
}

function textOf(body: RequestInit["body"] | undefined): string | undefined {
  if (body instanceof URLSearchParams) return body.toString();
  return typeof body === "string" ? body : undefined;
}

/** An RFC 7591 client registration. */
function isRegistration(text: string): boolean {
  if (!text.startsWith("{")) return false;
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    return typeof body.client_name === "string" && Array.isArray(body.redirect_uris) && body.jsonrpc === undefined;
  } catch {
    return false;
  }
}

/** The grant's lock is held while a refresh is posted, so the request may not wait for ever. */
function bounded(signal: RequestInit["signal"]): AbortSignal {
  const timeout = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** `send` under the rules of the session this request belongs to; `send` itself for any other request. */
export async function mcpOAuthFetch(send: Fetch, input: Parameters<Fetch>[0], init?: RequestInit): Promise<Response> {
  const session = unattended.getStore();
  if (session === undefined) return send(input, init);
  const url = input instanceof Request ? input.url : String(input);
  if (session.stored !== undefined && session.stored.size > 0) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const server = session.stored.get(headers.get("authorization") ?? "");
    if (server !== undefined) return sendSignedIn(session, server, send, input, init, headers);
  }
  const text = textOf(init?.body);
  if (init?.method?.toUpperCase() === "POST" && text !== undefined) {
    if (isRegistration(text)) {
      // The adapter takes this for a server that needs a sign-in, which it does.
      throw new UnauthorizedError("This MCP server needs a sign-in that a person starts in Settings.");
    }
    if (text.includes("grant_type=refresh_token")) {
      const form = new URLSearchParams(text);
      const posted = form.get("refresh_token");
      const grant = posted === null
        ? undefined
        : await runWithOwner(session.owner, () => findMcpGrantForRefresh(session.servers, url, form));
      if (grant && posted !== null) {
        return runWithOwner(session.owner, () =>
          refreshMcpGrantOnce(grant.name, grant.url, posted, () =>
            unattended.exit(() => send(input, { ...init, signal: bounded(init.signal) }))));
      }
    }
  }
  const response = await send(input, init);
  if (response.status === 401) {
    for (const [name, at] of session.refused?.urls ?? []) if (sameUrl(url, at)) session.refused!.names.add(name);
  }
  const server = session.servers.find((item) => sameUrl(url, item.url));
  return (server && (await wider(session, server, response))) ?? response;
}

/** The first of the session's servers whose grant is dead. */
export async function deadMcpSignIn(session: McpSessionSignIns): Promise<string | undefined> {
  const names = [...session.servers, ...(session.stored?.values() ?? [])].map((server) => server.name);
  for (const name of names) {
    if (await runWithOwner(session.owner, () => mcpReconnectNeeded(name))) return name;
  }
  return undefined;
}

type Handler = (...args: unknown[]) => unknown;
type Result = { content: Array<{ type: string; text?: string }>; details?: { error?: unknown; server?: unknown } };

/** The adapter's handlers and tools, run as this session's. */
export function underSessionSignIns(factory: ExtensionFactory, session: McpSessionSignIns): ExtensionFactory {
  const scoped = (handler: Handler): Handler => (...args) => unattended.run(session, () => handler(...args));
  const ownSignIns = (execute: Handler): Handler => async (...args) => {
    const result = (await scoped(execute)(...args)) as Result;
    // The adapter's own words for a dead grant do not say what to do.
    const dead = result?.details?.error === undefined ? undefined : await deadMcpSignIn(session);
    return dead === undefined
      ? result
      : { ...result, content: [...result.content, { type: "text" as const, text: reconnectNeededMessage(dead) }] };
  };
  return (pi) => {
    const api = new Proxy(pi, {
      get(target, property, receiver) {
        if (property === "on") {
          return (event: string, handler: Handler) => (target.on as (e: string, h: Handler) => unknown)(event, scoped(handler));
        }
        if (property === "registerTool") {
          return (tool: { execute: Handler }) =>
            (target.registerTool as (t: unknown) => unknown)({ ...tool, execute: ownSignIns(tool.execute) });
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    return unattended.run(session, () => factory(api));
  };
}
