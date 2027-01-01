/**
 * What each MCP server lists, as the SDK client reads it. The adapter keeps no annotations and offers no hook for a
 * listing, so the client's `listTools` and `listResources` are wrapped, and act only inside a session's `run`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/client";
import { resourceToolName, type McpListedTool, type McpPinKind } from "../config/mcpToolPins.js";

export type McpListingSink = (server: string, kind: McpPinKind, listed: McpListedTool[]) => void;

const listings = new AsyncLocalStorage<McpListingSink>();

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
    const sink = listings.getStore();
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

let wrapped = false;

/** Runs `work`, and what it starts, with `sink` told of every complete listing. */
export function runListingMcpTools<T>(sink: McpListingSink, work: () => T): T {
  if (!wrapped) {
    wrap("listTools", "tools", listedTool);
    wrap("listResources", "resources", listedResource);
    wrapped = true;
  }
  return listings.run(sink, work);
}
