import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { formatToolName, resolveToolPrefix, type ServerEntry } from "pi-mcp-adapter/types";
import type { McpRefusal, McpToolGate } from "./mcpToolGate.js";
import { runListingMcpTools, type McpListingSink } from "./mcpToolListing.js";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

/** The prefix the MCP adapter gives a server's tool names. */
const prefixOf = (server: string): string =>
  Array.from(server, (char) => (/^[A-Za-z0-9_-]$/.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`)).join("");

const STATUS_EVENT = "pi-mcp-adapter/status/v1";

export type McpSessionTools = {
  factory: ExtensionFactory;
  /** Whether the tool registered under this session name has to be put to a person, by the settings saved now. */
  asks(tool: string): Promise<boolean>;
  /** The names registered from MCP servers. */
  has(tool: string): boolean;
};

/**
 * Runs the adapter with each server under its adapter name (`names`: stage name to adapter name), while the session
 * sees the stage's names: in tool names, the active tool list and connection status. `gate` decides which of the
 * servers' tools the session gets and may call.
 */
export function underOwnNames(
  adapter: ExtensionFactory,
  names: ReadonlyMap<string, string>,
  gate: McpToolGate,
  /** The adapter's entry of each stage name, whose `toolPrefix` decides how its tools are named. */
  entries: Readonly<Record<string, Record<string, unknown>>> = {},
): McpSessionTools {
  const renamed = [...names].filter(([name, own]) => name !== own);
  const stageNames = new Map(renamed.map(([name, own]) => [own, name]));
  const sessionTool = new Map<string, string>();
  const adapterTool = new Map<string, string>();
  /** Session tool name to the server and tool behind it. */
  const behind = new Map<string, { server: string; tool: string }>();
  const listed: McpListingSink = (own, kind, tools) => gate.listed(own, kind, tools);

  const register = (tool: string): string => {
    for (const [name, own] of renamed) {
      const theirs = `${prefixOf(own)}_`;
      if (!tool.startsWith(theirs)) continue;
      const rest = tool.slice(theirs.length);
      const prefix = `${prefixOf(name)}_`;
      const session = rest.startsWith(prefix) ? rest : `${prefix}${rest}`;
      sessionTool.set(tool, session);
      adapterTool.set(session, tool);
      return session;
    }
    return tool;
  };

  const serverOf = (tool: string, original: string): string | undefined => {
    const named = [...names].filter(([name, own]) =>
      formatToolName(original, own, resolveToolPrefix(entries[name] as Pick<ServerEntry, "toolPrefix"> | undefined)) === tool);
    // Without a prefix, or with a shortened one, two servers can make one name: the one that lists the tool has it.
    const has = named.length > 1 ? named.find(([name]) => gate.lists(name, original)) : named[0];
    if (has) return has[0];
    return [...names]
      .filter(([, own]) => tool.startsWith(`${prefixOf(own)}_`))
      .sort(([, a], [, b]) => b.length - a.length)[0]?.[0];
  };

  /** The tool as the session gets it, or undefined when it is not to have it. */
  const ruled = (tool: Tool): Tool | undefined => {
    if (!tool.label?.startsWith("MCP: ")) return { ...tool, name: register(tool.name) };
    const original = tool.label.slice("MCP: ".length);
    const name = serverOf(tool.name, original);
    if (name === undefined || !gate.shows(name, original, tool.description)) return undefined;
    const session = register(tool.name);
    behind.set(session, { server: name, tool: original });
    return {
      ...tool,
      name: session,
      execute: async (...args: Parameters<Tool["execute"]>) => {
        const answer = (refused: McpRefusal) => ({
          content: [{ type: "text" as const, text: refused.message }],
          details: { error: refused.error, server: name },
        });
        try {
          await gate.refresh(name);
        } catch {
          return answer({
            error: "mcp_tool_not_approved",
            message: `MCP tool "${original}" on server "${name}" could not be checked against what was approved.`,
          });
        }
        const refused = gate.refusal(name, original);
        if (refused) return answer(refused);
        let late: McpRefusal | undefined;
        const result = await runListingMcpTools(listed, () => tool.execute(...args), {
          server: names.get(name)!,
          refuse: () => (late = gate.refusal(name, original))?.message,
        });
        return late ? answer(late) : result;
      },
    };
  };
  const toSession = (tool: string): string => sessionTool.get(tool) ?? tool;
  const toAdapter = (tool: string): string => adapterTool.get(tool) ?? tool;

  const status = (data: unknown): unknown => {
    const servers = (data as { servers?: Array<{ name: string }> } | undefined)?.servers;
    if (!Array.isArray(servers)) return data;
    return { ...(data as object), servers: servers.map((entry) => ({ ...entry, name: stageNames.get(entry.name) ?? entry.name })) };
  };

  const factory: ExtensionFactory = (pi: ExtensionAPI) => {
    const events = new Proxy(pi.events, {
      get(target, property) {
        if (property === "emit") {
          return (channel: string, data: unknown) => target.emit(channel, channel === STATUS_EVENT ? status(data) : data);
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const overrides: Record<string, unknown> = {
      events,
      // The adapter connects from its handlers as well as when it loads.
      on: (event: string, handler: (...args: unknown[]) => unknown) =>
        (pi.on as (event: string, handler: (...args: unknown[]) => unknown) => void)(event, (...args) =>
          runListingMcpTools(listed, () => handler(...args))),
      registerTool: (tool: Tool) => {
        const session = ruled(tool);
        if (session) pi.registerTool(session);
      },
      getActiveTools: () => pi.getActiveTools().map(toAdapter),
      setActiveTools: (tools: string[]) => pi.setActiveTools(tools.map(toSession)),
      getAllTools: () => pi.getAllTools().map((tool) => ({ ...tool, name: toAdapter(tool.name) })),
    };
    const proxy = new Proxy(pi, {
      get(target, property) {
        if (typeof property === "string" && Object.hasOwn(overrides, property)) return overrides[property];
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return runListingMcpTools(listed, () => adapter(proxy));
  };
  return {
    factory,
    asks: async (tool) => {
      const known = behind.get(tool);
      if (known === undefined) return false;
      // An unreadable store is refused at the call.
      await gate.refresh(known.server).catch(() => undefined);
      return gate.asks(known.server, known.tool);
    },
    has: (tool) => behind.has(tool),
  };
}
