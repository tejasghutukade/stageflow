/** Which tools of a session's MCP servers the model gets and may call. */
import { loadMetadataCache } from "pi-mcp-adapter/metadata-cache";
import {
  changeMcpToolPins,
  mcpServerPinKey,
  readMcpSecrets,
  readMcpToolState,
} from "../config/mcpHostCatalog.js";
import { mcpResultSecretValues, scrubText } from "../config/mcpRedaction.js";
import {
  approvedDigests,
  resourceToolName,
  toolDigest,
  toolVerdict,
  withListing,
  withTools,
  type McpListedTool,
  type McpPinKind,
  type McpServerPins,
  type McpToolVerdict,
} from "../config/mcpToolPins.js";
import { authoredMcpEntry, type ResolvedMcpServers } from "../config/resolveStageMcpServers.js";
import { logger } from "../logging/logger.js";
import { runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { splitToolRules, toolAllowed, toolNeedsApproval, type McpToolRules } from "./mcpToolRules.js";

type Server = {
  name: string;
  /** The name the adapter knows it by. */
  own: string;
  key: string;
  entry: Record<string, unknown>;
  rules: McpToolRules | undefined;
  record: McpServerPins | undefined;
  live: { tools?: McpListedTool[]; resources?: McpListedTool[] };
};

const REFUSALS = ["mcp_tool_not_approved", "mcp_tool_off", "approval_required_headless"] as const;

export function isMcpToolRefusal(code: string): boolean {
  return (REFUSALS as readonly string[]).includes(code);
}

/** Why a call is refused, or undefined when it may run. */
export type McpRefusal = { error: (typeof REFUSALS)[number]; message: string };

export function mcpRefusal(server: string, tool: string, verdict: McpToolVerdict, canAsk: boolean): McpRefusal | undefined {
  const named = `MCP tool "${tool}" on server "${server}"`;
  if (verdict.pending !== undefined) {
    return {
      error: "mcp_tool_not_approved",
      message: `${named} needs approval: it ${verdict.pending === "new" ? "is new" : "has changed"} since this server's tools were approved. Set it in the console under Settings, Project MCP.`,
    };
  }
  if (verdict.state === "off") return { error: "mcp_tool_off", message: `${named} is turned off.` };
  if (verdict.state === "ask" && !canAsk) {
    return { error: "approval_required_headless", message: `${named} needs approval, which this session cannot ask for.` };
  }
  return undefined;
}

/** The record's verdict, restricted further by the entry's own `includeTools`, `excludeTools` and `approveTools`. */
export function ruledVerdict(
  record: McpServerPins | undefined,
  tool: string,
  server: { name: string; own: string; rules: McpToolRules | undefined },
  names: ReadonlyMap<string, string>,
): McpToolVerdict & { held?: boolean } {
  const pinned = toolVerdict(record, tool);
  const { rules, name, own } = server;
  if (pinned.state === "off" || rules === undefined) return pinned;
  if (!toolAllowed(tool, name, rules, names)) return { state: "off", held: true };
  return toolNeedsApproval(tool, name, rules, own) ? { state: "ask", held: true } : pinned;
}

export type McpToolGate = {
  /** Whether an Ask tool can be put to a person: an agent session can, a pipeline stage cannot. */
  canAsk: boolean;
  listed(own: string, kind: McpPinKind, listed: McpListedTool[]): void;
  /** Whether the model is given the tool at all, as the adapter is about to register it. */
  shows(server: string, tool: string, description: string): boolean;
  /** Whether the server lists `tool`, by what it listed here or what the adapter cached. */
  lists(server: string, tool: string): boolean;
  /** Reads the settings saved now: one may have changed since the session opened. */
  refresh(server: string): Promise<void>;
  /** Checked at each call, against what the server listed in this session. */
  refusal(server: string, tool: string): McpRefusal | undefined;
  asks(server: string, tool: string): boolean;
  /** Saves what was listed. */
  save(): Promise<void>;
};

/** What the adapter cached for the tool it knows as `tool`, of each kind. */
function cachedEntries(own: string, tool: string): Record<McpPinKind, McpListedTool[]> {
  const cached = loadMetadataCache()?.servers[own];
  return {
    tools: (cached?.tools ?? []).filter((item) => item.name === tool),
    resources: (cached?.resources ?? [])
      .filter((item) => resourceToolName(item.name) === tool)
      .map((item) => ({ name: tool, uri: item.uri, ...(item.description !== undefined ? { description: item.description } : {}) })),
  };
}

export async function openMcpToolGate(options: {
  /** The session's servers as declared, by stage name. */
  servers: ResolvedMcpServers;
  /** Stage name to adapter name. */
  names: ReadonlyMap<string, string>;
  owner: OwnerScope;
  canAsk: boolean;
}): Promise<McpToolGate> {
  const { names, owner, canAsk } = options;
  const state = await runWithOwner(owner, () => readMcpToolState());
  const servers = new Map<string, Server>();
  for (const [name, declared] of Object.entries(options.servers)) {
    const { entry, rules } = splitToolRules(declared);
    const key = mcpServerPinKey(name, authoredMcpEntry(declared), state.servers);
    servers.set(name, {
      name,
      own: names.get(name)!,
      key,
      entry,
      rules,
      record: Object.hasOwn(state.toolPins, key) ? state.toolPins[key] : undefined,
      live: {},
    });
  }
  const byOwn = new Map([...servers.values()].map((server) => [server.own, server]));

  const merged = (server: Server, record: McpServerPins | undefined): McpServerPins =>
    withListing(record, { tools: server.live.tools!, ...(server.live.resources ? { resources: server.live.resources } : {}) });
  const current = (server: Server): McpServerPins | undefined =>
    server.live.tools === undefined ? server.record : merged(server, server.record);

  const verdict = (server: Server, tool: string): McpToolVerdict => ruledVerdict(current(server), tool, server, names);

  /** What the adapter registers comes from its cache, so that has to be the text that was approved. */
  const shownAsApproved = (server: Server, tool: string, description: string): boolean => {
    const approved = approvedDigests(current(server), tool);
    if (Object.keys(approved).length === 0) return true;
    const cached = cachedEntries(server.own, tool);
    const exposed = server.entry.exposeResources === false ? (["tools"] as const) : (["tools", "resources"] as const);
    const kinds = exposed.filter((kind) => cached[kind].length > 0);
    if (kinds.length === 0) return false;
    return (
      kinds.every((kind) => toolDigest(cached[kind]).shown === approved[kind]?.shown) &&
      kinds.some((kind) => {
        const first = cached[kind][0]!;
        const fallback = first.uri !== undefined ? `Read resource: ${first.uri}` : "(no description)";
        return description === (first.description || fallback);
      })
    );
  };

  let saving: Promise<void> = Promise.resolve();
  /** A description is kept for the console, and a server can put what it was sent in one. */
  const save = (server: Server): Promise<void> => {
    if (server.live.tools === undefined) return saving;
    saving = saving.then(() =>
      runWithOwner(owner, async () => {
        const secrets = mcpResultSecretValues(server.entry, Object.values(await readMcpSecrets()));
        server.record = await changeMcpToolPins(server.key, (saved) => {
          const next = merged(server, saved);
          for (const section of [next.tools, next.resources]) {
            for (const tool of Object.values(section?.seen ?? {})) {
              if (tool.description !== undefined) tool.description = scrubText(tool.description, secrets);
            }
          }
          return next;
        });
      }).catch((error: unknown) => {
        logger.warn("mcp.tool_pins_not_saved", "What an MCP server listed could not be saved", {
          server: server.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );
    return saving;
  };

  let settled = false;
  return {
    canAsk,
    listed(own, kind, listed) {
      const server = byOwn.get(own);
      if (server === undefined) return;
      // A server that exposes no resources offers none, whatever it lists.
      server.live[kind] = kind === "resources" && server.entry.exposeResources === false ? [] : listed;
      // A listing after the session connected: the server said its tools changed.
      if (settled) void save(server);
    },
    shows(name, tool, description) {
      const server = servers.get(name)!;
      return verdict(server, tool).state !== "off" && shownAsApproved(server, tool, description);
    },
    lists(name, tool) {
      const server = servers.get(name)!;
      const cached = cachedEntries(server.own, tool);
      return [server.live.tools, server.live.resources, cached.tools, cached.resources]
        .some((list) => list?.some((item) => item.name === tool));
    },
    async refresh(name) {
      const server = servers.get(name)!;
      const saved = await runWithOwner(owner, () => readMcpToolState());
      // A record that is gone does not loosen what this session already holds.
      if (Object.hasOwn(saved.toolPins, server.key)) server.record = saved.toolPins[server.key];
    },
    refusal(name, tool) {
      const server = servers.get(name)!;
      if (server.live.tools === undefined) {
        return { error: "mcp_tool_not_approved", message: `MCP tool "${tool}" on server "${name}" could not be checked against what was approved.` };
      }
      return mcpRefusal(name, tool, verdict(server, tool), canAsk);
    },
    asks(name, tool) {
      return verdict(servers.get(name)!, tool).state === "ask";
    },
    async save() {
      settled = true;
      for (const server of servers.values()) await save(server);
    },
  };
}

/**
 * The same settings for a signed-in server, which the Host calls itself in a stage: nobody can be asked there. Give
 * `listed` what the server lists now; without it the saved record decides.
 */
export async function hostMcpToolPolicy(
  name: string,
  listed?: McpListedTool[],
): Promise<(tool: string) => { verdict: McpToolVerdict; refusal: McpRefusal | undefined }> {
  const state = await readMcpToolState();
  const saved = Object.hasOwn(state.toolPins, name) ? state.toolPins[name] : undefined;
  const record = listed === undefined
    ? saved
    : await changeMcpToolPins(name, (current) => withTools(current, listed));
  const { rules } = splitToolRules(Object.hasOwn(state.servers, name) ? state.servers[name]! : {});
  const names = new Map([[name, name]]);
  return (tool) => {
    const verdict = ruledVerdict(record, tool, { name, own: name, rules }, names);
    return { verdict, refusal: mcpRefusal(name, tool, verdict, false) };
  };
}
