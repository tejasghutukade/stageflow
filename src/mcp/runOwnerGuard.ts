import type { McpServer } from "@modelcontextprotocol/server";
import { getRequestOwner } from "../owner/context.js";
import { runHiddenFrom, runNotFoundMessage } from "../owner/runOwner.js";
import type { RunStore } from "../runstore/port.js";
import { textResult } from "./toolResults.js";

const RUN_ID_KEYS = ["runId", "run_id"] as const;

function runIdArgument(args: unknown): string | undefined {
  if (args === null || typeof args !== "object") return undefined;
  for (const key of RUN_ID_KEYS) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** Every tool that takes a run id answers "not found" for a run another owner started. */
export function withRunOwnerGuard(server: McpServer, store: Pick<RunStore, "readRunOwnerAllOwners">): McpServer {
  const registerTool = (name: string, config: unknown, handler: (args: unknown, ctx: unknown) => unknown) => {
    const guarded = async (args: unknown, ctx: unknown) => {
      const runId = runIdArgument(args);
      if (runId !== undefined && (await runHiddenFrom(store, runId, getRequestOwner()))) {
        return textResult({ error: runNotFoundMessage(runId), status: 404 }, true);
      }
      return handler(args, ctx);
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
