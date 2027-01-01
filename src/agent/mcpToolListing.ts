/**
 * What each MCP server lists, as the SDK client reads it. The adapter keeps no annotations and offers no hook for a
 * listing, so the client's `listTools` and `listResources` are wrapped, and act only inside a session's `run`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/client";
import { resourceToolName, type McpListedTool, type McpPinKind } from "../config/mcpToolPins.js";

export type McpListingSink = (server: string, kind: McpPinKind, listed: McpListedTool[]) => void;

/** Asked as a request that runs a tool or reads a resource is sent: why it may not be, or undefined. */
export type McpSendCheck = { server: string; refuse: () => string | undefined };

const listings = new AsyncLocalStorage<{ sink: McpListingSink; check?: McpSendCheck }>();

/** The name the adapter gives its client for a server. */
const CLIENT_PREFIX = "pi-mcp-";

type Page = { nextCursor?: string; tools?: unknown[]; resources?: unknown[] };
type ListCall = (this: object, params?: { cursor?: string }, ...rest: unknown[]) => Promise<Page>;

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function listedTool(raw: Record<string, unknown>): McpListedTool {
  const description = text(raw.description);
  return {
    name: String(raw.name),
    ...(description !== undefined ? { description } : {}),
    ...(raw.inputSchema !== undefined ? { inputSchema: raw.inputSchema } : {}),
    ...(raw.annotations !== undefined ? { annotations: raw.annotations } : {}),
  };
}

function listedResource(raw: Record<string, unknown>): McpListedTool {
  const description = text(raw.description);
  return {
    name: resourceToolName(String(raw.name)),
    uri: String(raw.uri),
    ...(description !== undefined ? { description } : {}),
  };
}

function wrap(method: "listTools" | "listResources", kind: McpPinKind, of: (raw: Record<string, unknown>) => McpListedTool): void {
  const prototype = Client.prototype as unknown as Record<string, ListCall>;
  const original = prototype[method]!;
  const pages = new WeakMap<object, McpListedTool[]>();
  prototype[method] = async function (params, ...rest) {
    const result = await original.call(this, params, ...rest);
    const sink = listings.getStore()?.sink;
    const client = (this as { _clientInfo?: { name?: string } })._clientInfo?.name;
    if (sink === undefined || client === undefined || !client.startsWith(CLIENT_PREFIX)) return result;
    const sofar = params?.cursor === undefined ? [] : pages.get(this) ?? [];
    for (const raw of result[kind] ?? []) {
      if (raw !== null && typeof raw === "object") sofar.push(of(raw as Record<string, unknown>));
    }
    pages.set(this, sofar);
    if (result.nextCursor === undefined) sink(client.slice(CLIENT_PREFIX.length), kind, [...sofar]);
    return result;
  };
}

type Transport = { send: (message: { method?: string }, ...rest: unknown[]) => Promise<void> };
type ConnectCall = (this: object, transport: Transport, ...rest: unknown[]) => Promise<void>;

/**
 * The adapter reconnects and lists again inside a call, so the last check is the one made as the request leaves. The
 * transport carries what every way of calling sends, tasks included.
 */
function wrapConnect(): void {
  const prototype = Client.prototype as unknown as { connect: ConnectCall };
  const original = prototype.connect;
  prototype.connect = async function (transport, ...rest) {
    const client = (this as { _clientInfo?: { name?: string } })._clientInfo?.name;
    if (client?.startsWith(CLIENT_PREFIX)) {
      const server = client.slice(CLIENT_PREFIX.length);
      const send = transport.send;
      transport.send = function (this: Transport, message, ...more) {
        const check = listings.getStore()?.check;
        if (check?.server === server && (message.method === "tools/call" || message.method === "resources/read")) {
          const reason = check.refuse();
          if (reason !== undefined) return Promise.reject(new Error(reason));
        }
        return send.call(this, message, ...more);
      };
    }
    return original.call(this, transport, ...rest);
  };
}

let wrapped = false;

/** Runs `work`, and what it starts, with `sink` told of every complete listing and `check` asked before each call. */
export function runListingMcpTools<T>(sink: McpListingSink, work: () => T, check?: McpSendCheck): T {
  if (!wrapped) {
    wrap("listTools", "tools", listedTool);
    wrap("listResources", "resources", listedResource);
    wrapConnect();
    wrapped = true;
  }
  return listings.run({ sink, ...(check ? { check } : {}) }, work);
}
