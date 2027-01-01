import type { McpServer } from "@modelcontextprotocol/server";
import {
  CapabilityDisabledError,
  capabilityDisabledBody,
  isCapabilityDisabledByHost,
  type HostCapabilityId,
} from "../server/hostCapabilities.js";
import { TOOL_META } from "../toolkit/meta.js";
import { textResult } from "./toolResults.js";

/** The capability that switches a tool off: its whole toolset's, or the one its `validate` kind reads. */
export function mcpToolCapability(name: string, args?: unknown): HostCapabilityId | undefined {
  if (name === "validate") {
    const kind = (args as { kind?: unknown } | undefined)?.kind;
    if (kind === "eval") return "evals";
    if (kind === "connection_recipient") return "channel_connections";
    return undefined;
  }
  const toolset = TOOL_META[name]?.toolset;
  if (toolset === "evals") return "evals";
  if (toolset === "connections") return "channel_connections";
  return undefined;
}

function refused(capability: HostCapabilityId) {
  return textResult({ ...capabilityDisabledBody(capability), status: 403 }, true);
}

/** A tool whose capability is off answers `capability_disabled`, and so does any save refused below it. */
export function withToolCapability(server: McpServer): McpServer {
  const registerTool = (name: string, config: unknown, handler: (args: unknown, ctx: unknown) => unknown) => {
    const guarded = async (args: unknown, ctx: unknown) => {
      const capability = mcpToolCapability(name, args);
      if (capability !== undefined && isCapabilityDisabledByHost(capability)) return refused(capability);
      try {
        return await handler(args, ctx);
      } catch (err) {
        if (err instanceof CapabilityDisabledError) return refused(err.capability);
        throw err;
      }
    };
    return (server.registerTool as (n: string, c: unknown, h: unknown) => unknown)(name, config, guarded);
  };
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") return registerTool;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
