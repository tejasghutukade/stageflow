/** A server's tools with their Allow, Ask or Off setting, as the console and API read and save them. */
import { ruledVerdict } from "../agent/mcpToolGate.js";
import { splitToolRules } from "../agent/mcpToolRules.js";
import { requestOwnerOrLocal } from "./fileHostConfigStore.js";
import { changeMcpToolPins, mcpServerPinKey, readMcpToolState } from "./mcpHostCatalog.js";
import { grantNameForMcpTool, mcpAdapterServerName, type McpToolList } from "./mcpToolCache.js";
import {
  MCP_TOOL_STATES,
  UnlistedMcpTool,
  withToolStates,
  type McpSeenTool,
  type McpServerPins,
  type McpToolState,
} from "./mcpToolPins.js";
import { loadMcpCatalog, resolveStageMcpServers } from "./resolveStageMcpServers.js";

export type McpServerTool = {
  /** The name to put in an agent's `tools.mcp.<server>` list. */
  name: string;
  /** The server's own name for the tool, which a save uses. Absent until the server has listed to this Host. */
  tool?: string;
  description?: string;
  state?: McpToolState;
  /** Off until approved: the tool is new, or differs from what was approved. */
  needsApproval?: "new" | "changed";
  /** The server entry's own tool rules restrict it further than it is set here. */
  heldByConfig?: boolean;
};

export class McpToolSettingsError extends Error {
  constructor(readonly code: "not_found" | "invalid_body" | "tool_not_listed", message: string) {
    super(message);
    this.name = "McpToolSettingsError";
  }
}

async function lookup(projectRoot: string, name: string) {
  const state = await readMcpToolState();
  let entry: Record<string, unknown> | undefined = Object.hasOwn(state.servers, name) ? state.servers[name] : undefined;
  if (entry === undefined) {
    const catalog = await loadMcpCatalog(projectRoot, { scope: { kind: "validate" } }).catch(() => undefined);
    if (catalog === undefined || !Object.hasOwn(catalog.servers, name)) {
      throw new McpToolSettingsError("not_found", "Server not found");
    }
    // Keyed as a session keys it, which is by the entry with its variables filled.
    const resolved = await resolveStageMcpServers({ projectRoot, allowlist: [name], env: {}, scope: { kind: "probe" } })
      .catch(() => undefined);
    entry = resolved?.[name] ?? catalog.servers[name]!;
  }
  const key = mcpServerPinKey(name, entry, state.servers);
  return {
    key,
    rules: splitToolRules(entry).rules,
    record: Object.hasOwn(state.toolPins, key) ? state.toolPins[key] : undefined,
  };
}

function toolsOf(
  name: string,
  record: McpServerPins | undefined,
  rules: ReturnType<typeof splitToolRules>["rules"],
): McpServerTool[] {
  const seen = new Map<string, McpSeenTool>(
    Object.entries({ ...record?.tools?.seen, ...record?.resources?.seen }),
  );
  const own = mcpAdapterServerName(name, requestOwnerOrLocal());
  const names = new Map([[name, own]]);
  return [...seen]
    .map(([tool, { description }]) => {
      const verdict = ruledVerdict(record, tool, { name, own, rules }, names);
      return {
        name: grantNameForMcpTool(name, tool),
        tool,
        ...(description !== undefined ? { description } : {}),
        state: verdict.state,
        ...(verdict.pending !== undefined ? { needsApproval: verdict.pending } : {}),
        ...(verdict.held ? { heldByConfig: true } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** `cached` is what the adapter last cached, shown for a server that has listed nothing to this Host since. */
export async function listMcpServerTools(
  projectRoot: string,
  name: string,
  cached: McpToolList | undefined,
): Promise<{ name: string; tools: McpServerTool[] | null; cachedAt?: number }> {
  const found = await lookup(projectRoot, name).catch((error: unknown) => {
    if (error instanceof McpToolSettingsError) return undefined;
    throw error;
  });
  const listed = found?.record?.tools ? toolsOf(name, found.record, found.rules) : cached?.tools;
  if (listed === undefined) return { name, tools: null };
  return { name, tools: listed, ...(cached ? { cachedAt: cached.cachedAt } : {}) };
}

/** Approves each tool in `states` as the server last listed it, with the setting given. */
export async function saveMcpServerTools(
  projectRoot: string,
  name: string,
  states: unknown,
): Promise<{ name: string; tools: McpServerTool[] }> {
  if (
    states === null || typeof states !== "object" || Array.isArray(states) ||
    Object.values(states).some((state) => !MCP_TOOL_STATES.includes(state as McpToolState))
  ) {
    throw new McpToolSettingsError("invalid_body", `"tools" must map tool names to "allow", "ask" or "off"`);
  }
  const { key, rules } = await lookup(projectRoot, name);
  try {
    const record = await changeMcpToolPins(key, (current) => withToolStates(current ?? {}, states as Record<string, McpToolState>));
    return { name, tools: toolsOf(name, record, rules) };
  } catch (error) {
    if (error instanceof UnlistedMcpTool) {
      throw new McpToolSettingsError("tool_not_listed", `${error.message}. Check the server first.`);
    }
    throw error;
  }
}

/** How many of a server's tools wait for approval. */
export async function mcpToolsNeedingApproval(projectRoot: string, name: string): Promise<number> {
  const { toolPins } = await readMcpToolState();
  // Nothing listed yet: nothing waits, and the entry need not be resolved.
  if (!Object.keys(toolPins).some((key) => key === name || key.startsWith(`${name}@`))) return 0;
  const { record, rules } = await lookup(projectRoot, name);
  return toolsOf(name, record, rules).filter((tool) => tool.needsApproval !== undefined).length;
}
