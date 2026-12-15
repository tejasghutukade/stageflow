import { Effect } from "effect";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { runEffect } from "../effect/runEffect.js";
import { getRequestOwner } from "../owner/context.js";
import { runHiddenFrom } from "../owner/runOwner.js";
import { projectRun } from "../projection/projectRun.js";
import type { McpToolDeps } from "./deps.js";

export const RUN_RESOURCE_URI_TEMPLATE = "stageflow://runs/{runId}";

export function runResourceUri(runId: string): string {
  return `stageflow://runs/${runId}`;
}

function storeDep<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
}

export function registerRunResources(
  server: McpServer,
  deps: McpToolDeps,
): void {
  const { store } = deps;

  server.registerResource(
    "run",
    new ResourceTemplate(RUN_RESOURCE_URI_TEMPLATE, {
      list: async () => {
        const runs = await storeDep(() => store.listRuns(getRequestOwner()));
        return {
          resources: runs.map((run) => ({
            uri: runResourceUri(run.run_id),
            name: run.run_id,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      description:
        "Lean Stageflow run projection (same shape as get_run; no stage events)",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const runId = variables.runId;
      if (typeof runId !== "string" || runId.length === 0) {
        throw new ResourceNotFoundError(uri.href);
      }
      if (await runHiddenFrom(store, runId, getRequestOwner())) throw new ResourceNotFoundError(uri.href);
      try {
        const detail = await storeDep(() => store.readRun(getRequestOwner(), runId));
        const projected = projectRun(detail);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(projected, null, 2),
            },
          ],
        };
      } catch {
        throw new ResourceNotFoundError(uri.href);
      }
    },
  );
}
