import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { toolAllowed, toolNeedsApproval, type McpToolRules } from "./mcpToolRules.js";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

/** The prefix the MCP adapter gives a server's tool names. */
const prefixOf = (server: string): string =>
  Array.from(server, (char) => (/^[A-Za-z0-9_-]$/.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`)).join("");

const STATUS_EVENT = "pi-mcp-adapter/status/v1";

/**
 * Runs the adapter with each server under its adapter name (`names`: stage name to adapter name), while the session
 * sees the stage's names: in tool names, the active tool list and connection status.
 */
export function underOwnNames(
  adapter: ExtensionFactory,
  names: ReadonlyMap<string, string>,
  rules: ReadonlyMap<string, McpToolRules> = new Map(),
): ExtensionFactory {
  const renamed = [...names].filter(([name, own]) => name !== own);
  if (renamed.length === 0) return adapter;
  const stageNames = new Map(renamed.map(([name, own]) => [own, name]));
  const sessionTool = new Map<string, string>();
  const adapterTool = new Map<string, string>();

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

  /** The tool as the session gets it, or undefined when the stage's server rules hide it. */
  const ruled = (tool: Tool): Tool | undefined => {
    const server = renamed.find(([, own]) => tool.name.startsWith(`${prefixOf(own)}_`));
    const rule = server && rules.get(server[0]);
    const session = { ...tool, name: register(tool.name) };
    if (!server || !rule) return session;
    const [name, own] = server;
    const original = tool.label.replace(/^MCP: /, "");
    if (!toolAllowed(original, name, rule, names)) return undefined;
    if (!toolNeedsApproval(original, name, rule, own)) return session;
    return {
      ...session,
      execute: async () => ({
        content: [{ type: "text" as const, text: `MCP tool "${original}" on server "${name}" needs approval, which this session cannot ask for.` }],
        details: { error: "approval_required_headless", server: name },
      }),
    };
  };
  const toSession = (tool: string): string => sessionTool.get(tool) ?? tool;
  const toAdapter = (tool: string): string => adapterTool.get(tool) ?? tool;

  const status = (data: unknown): unknown => {
    const servers = (data as { servers?: Array<{ name: string }> } | undefined)?.servers;
    if (!Array.isArray(servers)) return data;
    return { ...(data as object), servers: servers.map((entry) => ({ ...entry, name: stageNames.get(entry.name) ?? entry.name })) };
  };

  return (pi: ExtensionAPI) => {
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
      registerTool: (tool: Tool) => {
        const session = ruled(tool);
        if (session) pi.registerTool(session);
      },
      getActiveTools: () => pi.getActiveTools().map(toAdapter),
      setActiveTools: (tools: string[]) => pi.setActiveTools(tools.map(toSession)),
      getAllTools: () => pi.getAllTools().map((tool) => ({ ...tool, name: toAdapter(tool.name) })),
    };
    return adapter(
      new Proxy(pi, {
        get(target, property) {
          if (typeof property === "string" && Object.hasOwn(overrides, property)) return overrides[property];
          const value = Reflect.get(target, property) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    );
  };
}
