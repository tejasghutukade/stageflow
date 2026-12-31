import { loadMetadataCache } from "pi-mcp-adapter/metadata-cache";
import { createToolSelectorCandidateIndex, getToolNameCandidates, isToolAllowed, matchesToolPattern } from "pi-mcp-adapter/types";

/**
 * A server's `includeTools`, `excludeTools` and `approveTools`. The adapter matches them against the name it knows the
 * server by, so a server it knows by another name has them applied here instead, with the adapter's own matching
 * against the stage's name.
 */
export type McpToolRules = { includeTools?: unknown; excludeTools?: unknown; approveTools?: unknown };

/** Splits a server entry into what the adapter gets and the rules applied for it. */
export function splitToolRules(entry: Record<string, unknown>): { entry: Record<string, unknown>; rules: McpToolRules | undefined } {
  const { includeTools, excludeTools, approveTools, ...rest } = entry;
  const ruled = includeTools !== undefined || excludeTools !== undefined || approveTools !== undefined;
  return { entry: rest, rules: ruled ? { includeTools, excludeTools, approveTools } : undefined };
}

/** The server's tool names as the adapter cached them under `own`. */
function cachedNames(own: string): string[] {
  return (loadMetadataCache()?.servers[own]?.tools ?? []).map((tool) => tool.name);
}

function candidatesOf(tools: readonly string[], server: string): Set<string> {
  return new Set(tools.flatMap((tool) => [...getToolNameCandidates(tool, server, "server", false)]));
}

/** Whether the model may see `tool`. `servers` maps every attached stage name to its adapter name. */
export function toolAllowed(tool: string, server: string, rules: McpToolRules, servers: ReadonlyMap<string, string>): boolean {
  const all = new Set([...servers].flatMap(([name, own]) => [...candidatesOf(cachedNames(own), name)]));
  return isToolAllowed(tool, server, "server", rules.includeTools, rules.excludeTools, createToolSelectorCandidateIndex(all));
}

/** A tool may destroy unless its server says otherwise; reading a resource never does. */
function mayDestroy(tool: string, own: string): boolean {
  const cached = loadMetadataCache()?.servers[own];
  const known = cached?.tools.find((candidate) => candidate.name === tool);
  if (known) return known.annotations?.readOnlyHint !== true && known.annotations?.destructiveHint !== false;
  return !(tool.startsWith("read_") && (cached?.resources.length ?? 0) > 0);
}

/** The adapter's rule for a server's own `approveTools`, which it does not export. */
export function toolNeedsApproval(tool: string, server: string, rules: McpToolRules, own: string): boolean {
  const approval = rules.approveTools;
  if (approval === undefined || approval === false) return false;
  if (approval === "destructive") return mayDestroy(tool, own);
  // As in the adapter, a value it does not know asks for every tool.
  if (!Array.isArray(approval)) return true;
  if (approval.length === 0) return false;
  const current = getToolNameCandidates(tool, server, "server", false);
  if (matchesToolPattern(current, approval)) return true;
  const legacy = getToolNameCandidates(tool, server, "server");
  const emitted = [...current].find((candidate) => candidate !== tool)?.replace(/-/g, "_");
  if (emitted) legacy.add(emitted);
  const others = candidatesOf(cachedNames(own), server);
  for (const candidate of current) {
    legacy.delete(candidate);
    others.delete(candidate);
  }
  return approval.some((pattern) => matchesToolPattern(legacy, [pattern]) && !matchesToolPattern(others, [pattern]));
}
