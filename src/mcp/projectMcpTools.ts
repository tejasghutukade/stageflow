import { Effect } from "effect";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { probeProjectMcpServer } from "../agent/piIsolatedMcpProbe.js";
import { runEffect } from "../effect/runEffect.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";

export function registerProjectMcpTools(
  server: McpServer,
  deps: McpToolDeps,
): void {
  const { cwd, projectRoot } = deps;
  const root = projectRoot ?? cwd;

  server.registerTool(
    "probe_project_mcp",
    {
      description:
        "Probe one named git-root .mcp.json server with connect-and-exit. Inspect is not attach; YAML mcp: still allowlists what a stage receives.",
      inputSchema: z.object({
        name: z.string(),
      }),
    },
    async ({ name }, ctx) => {
      const result = await runEffect(
        Effect.tryPromise({
          try: () =>
            probeProjectMcpServer({
              projectRoot: root,
              name,
              signal: ctx.mcpReq.signal,
            }),
          catch: (cause): Error => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      );
      return textResult(result);
    },
  );
}
