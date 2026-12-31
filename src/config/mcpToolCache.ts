import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { servingHostOwnerId } from "../owner/context.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import { requestOwnerOrLocal } from "./fileHostConfigStore.js";

export type McpToolInfo = {
  /** The name to put in an agent's `tools.mcp.<server>` list. */
  name: string;
  description?: string;
};

export type McpToolList = { tools: McpToolInfo[]; cachedAt: number };

/**
 * The name an agent grants for one MCP tool. The adapter exposes `<server>_<tool>` to Pi (dots in the
 * tool name become underscores) and the runtime strips `<server>_` again, so the grant is the
 * sanitised tool name without that prefix.
 */
export function grantNameForMcpTool(server: string, tool: string): string {
  const sanitized = tool.replace(/\./g, "_");
  return sanitized.startsWith(`${server}_`) && sanitized.length > server.length + 1
    ? sanitized.slice(server.length + 1)
    : sanitized;
}

/** Pi tool names the adapter cut to 64 characters, with the full `<server>_<tool>` name behind each. */
export type ShortenedMcpTools = ReadonlyMap<string, string>;

/** The adapter cuts a name over 64 characters, which most model providers refuse, to its first 55 plus a hash. */
export function isShortenedMcpToolName(piTool: string): boolean {
  return /^.{55}_[0-9a-f]{8}$/.test(piTool);
}

/**
 * The name the MCP adapter knows `owner`'s server by. The adapter keeps its tool cache (and sign-ins) by name alone,
 * so every owner but the local one and the serving Host's owner gets a name of its own.
 */
export function mcpAdapterServerName(server: string, owner: OwnerScope): string {
  return sameOwner(owner, LOCAL_OWNER) || owner.id === servingHostOwnerId() ? server : `${server}--${ownerSecretsDirName(owner).slice(0, 12)}`;
}

/**
 * Tools the adapter saw the last time it connected to `server` (it writes them to the Pi agent dir's
 * `mcp-cache.json`). Undefined when it has never connected.
 */
export function listCachedMcpTools(
  server: string,
  agentDir: string,
): McpToolList | undefined {
  const key = mcpAdapterServerName(server, requestOwnerOrLocal());
  const file = path.join(agentDir, "mcp-cache.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      servers?: Record<string, { tools?: Array<{ name?: unknown; description?: unknown }>; cachedAt?: unknown }>;
    };
    const entry = parsed.servers?.[key];
    if (!entry || !Array.isArray(entry.tools)) return undefined;
    const tools: McpToolInfo[] = [];
    for (const tool of entry.tools) {
      if (typeof tool.name !== "string") continue;
      tools.push({
        name: grantNameForMcpTool(server, tool.name),
        ...(typeof tool.description === "string" && tool.description ? { description: tool.description } : {}),
      });
    }
    tools.sort((a, b) => a.name.localeCompare(b.name));
    return { tools, cachedAt: typeof entry.cachedAt === "number" ? entry.cachedAt : 0 };
  } catch {
    return undefined;
  }
}
