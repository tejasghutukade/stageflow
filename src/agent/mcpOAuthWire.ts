/**
 * What the MCP adapter may do with sign-ins while it connects and calls for an agent or stage, where no person is
 * asking. The adapter registers a client and refreshes without a lock on its own, and offers no option for either, so
 * the rules are applied to the requests it makes (see `mcpWireStrip`, which passes them here).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { UnauthorizedError } from "@modelcontextprotocol/client";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  findMcpGrantForRefresh,
  insufficientScopeMessage,
  isMcpReconnectNeeded,
  noteMcpInsufficientScope,
  reconnectNeededMessage,
  refreshMcpGrantOnce,
} from "../config/mcpOAuth.js";
import { runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";

type Fetch = typeof globalThis.fetch;

export type McpSessionSignIns = {
  owner: OwnerScope;
  /** The session's `url` servers, by the names their sign-ins are kept under. */
  servers: readonly { name: string; url: string }[];
};

const unattended = new AsyncLocalStorage<McpSessionSignIns>();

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
  if (response.status !== 403) return response;
  const challenge = response.headers.get("www-authenticate") ?? "";
  const server = session.servers.find((item) => URL.canParse(url) && new URL(item.url).href === new URL(url).href);
  if (server === undefined || !/error="?insufficient_scope/.test(challenge)) return response;
  await response.body?.cancel();
  await runWithOwner(session.owner, () =>
    noteMcpInsufficientScope(server.name, server.url, /scope="([^"]*)"/.exec(challenge)?.[1]));
  // Without the challenge the adapter does not try to authorize again.
  return new Response(insufficientScopeMessage(server.name), { status: 403, headers: { "content-type": "text/plain" } });
}

/** The first of the session's servers whose grant is dead. */
export function deadMcpSignIn(session: McpSessionSignIns): string | undefined {
  return session.servers.find((server) => isMcpReconnectNeeded(server.name))?.name;
}

type Handler = (...args: unknown[]) => unknown;
type Result = { content: Array<{ type: string; text?: string }>; details?: { error?: unknown; server?: unknown } };

/** The adapter's handlers and tools, run as this session's. */
export function underSessionSignIns(factory: ExtensionFactory, session: McpSessionSignIns): ExtensionFactory {
  const scoped = (handler: Handler): Handler => (...args) => unattended.run(session, () => handler(...args));
  const ownSignIns = (execute: Handler): Handler => async (...args) => {
    const result = (await scoped(execute)(...args)) as Result;
    // The adapter's own words for a dead grant do not say what to do.
    const dead = result?.details?.error === undefined ? undefined : deadMcpSignIn(session);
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
