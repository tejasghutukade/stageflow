import { grantNameForMcpTool, isShortenedMcpToolName, type ShortenedMcpTools } from "../../config/mcpToolCache.js";
import { grantIdForPiTool } from "./types.js";

/** A Pi tool name's grant id. Grants, approvals and traces use a tool's full name, also when the model sees a cut one. */
export function grantIdForSessionTool(
  piTool: string,
  mcpServers: readonly string[],
  subAgents: readonly string[],
  shortened: ShortenedMcpTools | undefined,
): string {
  const owner = shortened?.get(piTool);
  if (owner !== undefined) return `${owner.server}.${grantNameForMcpTool(owner.server, owner.tool)}`;
  return grantIdForPiTool(piTool, mcpServers, subAgents);
}

/** The MCP tools an agent's `tools.mcp` grants. A shortened name with no known owner cannot be checked and is left out. */
export function grantedMcpToolNames(
  granted: Record<string, readonly string[]>,
  names: readonly string[],
  shortened: ShortenedMcpTools,
): string[] {
  const servers = Object.keys(granted);
  return names.filter((name) => {
    if (isShortenedMcpToolName(name) && !shortened.has(name)) return false;
    const id = grantIdForSessionTool(name, servers, [], shortened);
    const dot = id.indexOf(".");
    if (dot < 0) return false;
    const allowed = granted[id.slice(0, dot)];
    return allowed !== undefined && (allowed.includes("*") || allowed.includes(id.slice(dot + 1)));
  });
}
