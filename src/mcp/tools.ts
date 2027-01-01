import { getRequestOwner } from "../owner/context.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerCatalogTools } from "./catalogTools.js";
import { registerCheckoutTools } from "./checkoutTools.js";
import { registerControlTools } from "./controlTools.js";
import { registerProjectMcpTools } from "./projectMcpTools.js";
import { registerPipelineAuthorTools } from "./pipelineAuthorTools.js";
import { registerProviderTools } from "./providerTools.js";
import { registerEvalTools } from "./evalTools.js";
import { registerTriggerTools } from "./triggerTools.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";
import { waitRun } from "../runread/waitRun.js";

import { registerAgentTools } from "./agentTools.js";
import { registerArtifactTools } from "./artifactTools.js";
import { registerFunctionTools } from "./functionTools.js";
import { registerCatalogWriteTools } from "./catalogWriteTools.js";
import { registerConnectionTools } from "./connectionTools.js";
import { registerGetStartedTool } from "./getStartedTool.js";
import { registerMemoryHostTools } from "./memoryHostTools.js";
import { withToolDefaults } from "./defineTool.js";
import { withRunOwnerGuard } from "./runOwnerGuard.js";
import { withToolScope } from "./toolScopes.js";
import { withToolCapability } from "./toolCapabilities.js";
import { runStartRun } from "./startRunMcpKinds.js";
import { startRunFlatSchema } from "../toolkit/runToolModes.js";
import { catalogReadErrorMessage, CatalogSourceError } from "../config/catalogSource.js";
import { PipelineValidationError } from "../runtime/pipelineValidationError.js";
import { PipelinePreflightError } from "../runtime/pipelineRunner.js";

export type { McpToolDeps };

export type RegisterMcpToolsOptions = {
  selectedTools?: readonly string[];
};

function serverWithToolSelection(rawServer: McpServer, selectedTools: readonly string[]): McpServer {
  const allowed = new Set(selectedTools);
  return new Proxy(rawServer, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (name: string, config: unknown, handler: unknown) => {
          if (!allowed.has(name)) return undefined;
          return (target.registerTool as (n: string, c: unknown, h: unknown) => unknown)(name, config, handler);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as McpServer;
}

export function registerMcpTools(
  rawServer: McpServer,
  deps: McpToolDeps,
  options?: RegisterMcpToolsOptions,
): void {
  const base =
    options?.selectedTools !== undefined ? serverWithToolSelection(rawServer, options.selectedTools) : rawServer;
  const { store } = deps;
  const server = withToolScope(withToolCapability(withRunOwnerGuard(withToolDefaults(base), store)));

  registerGetStartedTool(server, deps);
  registerCatalogTools(server, deps);
  registerControlTools(server, deps);
  registerCheckoutTools(server, deps);
  registerProviderTools(server, deps);
  registerProjectMcpTools(server, deps);
  registerTriggerTools(server, deps);
  registerEvalTools(server, deps);
  registerPipelineAuthorTools(server, deps);
  registerCatalogWriteTools(server, deps);
  registerConnectionTools(server, deps);
  registerMemoryHostTools(server, deps);
  registerAgentTools(server, deps);
  registerFunctionTools(server, deps);
  registerArtifactTools(server, deps);

  server.registerTool(
    "start_run",
    {
      description:
        "Start a pipeline run. pipeline: catalog-relative path or inline { id, stages: [...] } for one-off runs (no uses: refs); to reuse, use write_pipeline / write_task. task_path XOR task (inline task may set repository/ref or checkout; repository XOR checkout is task.binding_conflict). from_run: reruns the current pipeline file (inline: stored body) with the source run's task and run skills; pinned: true keeps its ref/SHA, not the pipeline. stage_action retry (same run) keeps the run's revision, if pinned. project_root, checkout (catalog-relative; preferred; absolute is absolute_path_not_allowed), checkout_override (alias), skip_gates, git_sha, ci_pr_url, ci_job_url, skills (name → { relativePath: utf-8 contents }; requires SKILL.md; under runs/<runId>/skills/, never the worktree). Returns { runId } or { runId, queued, queuePosition }. Errors: busy_capacity, busy_checkout, insufficient_disk, start.token_rejected, skills_*, run_skills_unavailable, inline_pipeline_too_large, catalog path-contract codes.",
      inputSchema: startRunFlatSchema,
    },
    async (args, ctx) => {
      try {
        return await runStartRun(deps, args, ctx.mcpReq.signal);
      } catch (err) {
        if (err instanceof PipelineValidationError) {
          return textResult({ error: "Pipeline validation failed", validation: err.result }, true);
        }
        if (err instanceof PipelinePreflightError) {
          return textResult(err.toNetworkBody(), true);
        }
        if (err instanceof CatalogSourceError) {
          return textResult(
            { error: catalogReadErrorMessage(err, String(err.path)), status: 400 },
            true,
          );
        }
        throw err;
      }
    },
  );

  server.registerTool(
    "wait_run",
    {
      description:
        "Long-poll until a run is waiting and/or terminal, or timeout_ms (default 60000, max 240000). until any (default), waiting, or terminal. Abort cancels the wait, not the run.",
      inputSchema: z.object({
        runId: z.string(),
        timeout_ms: z.number().optional(),
        until: z.enum(["any", "waiting", "terminal"]).optional(),
      }),
    },
    async ({ runId, timeout_ms, until }, ctx) => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      const shuttingDown = (): boolean => deps.waitSignal?.aborted === true;
      const result = await waitRun({
        store,
        owner: getRequestOwner(),
        runId,
        timeoutMs: timeout_ms,
        until,
        signal:
          deps.waitSignal === undefined
            ? ctx.mcpReq.signal
            : AbortSignal.any([ctx.mcpReq.signal, deps.waitSignal]),
        onProgress:
          progressToken !== undefined
            ? async (info) => {
                try {
                  await ctx.mcpReq.notify({
                    method: "notifications/progress",
                    params: {
                      progressToken,
                      progress: info.progress,
                      message: info.message,
                    },
                  });
                } catch {
                }
              }
            : undefined,
      });
      if (!result.ok) {
        if (result.code === "aborted" && shuttingDown()) {
          return textResult(
            { error: "Host is shutting down", status: 503, code: "host_shutting_down" },
            true,
          );
        }
        return textResult(
          {
            error: result.error,
            ...(result.status !== undefined ? { status: result.status } : {}),
            ...(result.code !== undefined ? { code: result.code } : {}),
          },
          true,
        );
      }
      return textResult({
        reason: result.reason,
        elapsed_ms: result.elapsed_ms,
        until: result.until,
        run: result.run,
      });
    },
  );
}
