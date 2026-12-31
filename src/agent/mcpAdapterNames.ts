import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** The prefix the MCP adapter gives a server's tool names. */
const prefixOf = (server: string): string =>
  Array.from(server, (char) => (/^[A-Za-z0-9_-]$/.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`)).join("");

const STATUS_EVENT = "pi-mcp-adapter/status/v1";

/**
 * Runs the adapter with each server under its adapter name (`names`: stage name to adapter name), while the session
 * sees the stage's names: in tool names, the active tool list and connection status.
 */
export function underOwnNames(adapter: ExtensionFactory, names: ReadonlyMap<string, string>): ExtensionFactory {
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
      registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => pi.registerTool({ ...tool, name: register(tool.name) }),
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
