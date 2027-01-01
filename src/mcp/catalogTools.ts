import { ownerHealthView } from "../server/healthSurfaces.js";
import { getRequestOwner } from "../owner/context.js";
import path from "node:path";
import { Effect } from "effect";
import { ModelCatalog } from "../models/catalog.js";
import { buildModelsResponse } from "../models/response.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  listPipelinesMultiProject,
  listTasksMultiProject,
} from "../config/multiProjectCatalog.js";
import { PACKAGE_VERSION, BUILD_SHA } from "../package-meta.js";
import { globalStageflowHome, stageflowHomeForDisplay } from "../project/globalHome.js";
import {
  getAuthStatus,
} from "../agent/providerAuth.js";
import type { ListRunsFilter, RunStatus } from "../runstore/port.js";
import { mapStoreLookupError } from "../server/operatorResults.js";
import type { McpToolDeps } from "./deps.js";
import { projectRun } from "../projection/projectRun.js";
import { textResult } from "./toolResults.js";
import { runConsoleUrl } from "./writeTarget.js";
import { listCatalogFlatSchema } from "../toolkit/catalogToolModes.js";
import { getRunFlatSchema, runStatsFlatSchema } from "../toolkit/runToolModes.js";
import {
  inspectProviderReadiness,
  mapProviderAuthError,
} from "../agent/providerInspect.js";
import { listProjectMcpCatalog } from "../config/resolveStageMcpServers.js";
import { buildRunExportPayload } from "../runstore/exportRunPayload.js";
import { redactRunManifestForRead } from "../runstore/runManifest.js";
import { collectRunStats } from "../runstore/runStats.js";
import { runSkillsDir } from "../runtime/runSkills.js";
import { listSkillsWithOrigin } from "../config/listSkills.js";
import { toolchainHealthMap } from "../preflight/toolchain.js";
import { validateFlatSchema } from "../toolkit/catalogToolModes.js";
import { runValidateKind } from "./validateMcpKinds.js";
import { catalogReadErrorMessage, CatalogSourceError } from "../config/catalogSource.js";
import { PipelineValidationError } from "../runtime/pipelineValidationError.js";
import { PipelinePreflightError } from "../runtime/pipelineRunner.js";
import { runEffect } from "../effect/runEffect.js";

function catalogDep<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof CatalogSourceError ||
        cause instanceof PipelineValidationError ||
        cause instanceof PipelinePreflightError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

const runStatusSchema = z.enum([
  "created",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

export function registerCatalogTools(server: McpServer, deps: McpToolDeps): void {
  const { manager, store, cwd, providerAuthContext, providerBoot } = deps;
  const agentDir = deps.agentDir ?? path.join(globalStageflowHome(), "agent");

  server.registerTool(
    "list_catalog",
    {
      description:
        "List pipelines, tasks, skills, models, MCP servers, providers, or host health. kind required. Optional project_root, or runId for skills.",
      inputSchema: listCatalogFlatSchema,
    },
    async (args) => {
      const parsed = listCatalogFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
          true,
        );
      }
      const { kind, project_root, runId } = parsed.data;
      const mcpRoot = deps.projectRoot ?? cwd;
      switch (kind) {
        case "pipelines": {
          const result = await catalogDep(() =>
            listPipelinesMultiProject({
              store,
              bootCwd: cwd,
              projectRootFilter: project_root,
              beforeRoot: async (root) => {
                if (deps.catalogDefinitions?.enabled) await deps.catalogDefinitions.sync(getRequestOwner(), root.path);
              },
            }),
          );
          if (
            result.root_errors.some((e) => e.code === "unknown_project_root") &&
            result.items.length === 0
          ) {
            return textResult(
              {
                error: result.root_errors[0]!.message,
                code: "unknown_project_root",
                root_errors: result.root_errors,
              },
              true,
            );
          }
          return textResult({
            pipelines: result.items,
            root_errors: result.root_errors,
            ...(result.tip !== undefined ? { tip: result.tip } : {}),
          });
        }
        case "tasks": {
          const result = await catalogDep(() =>
            listTasksMultiProject({
              store,
              bootCwd: cwd,
              projectRootFilter: project_root,
              beforeRoot: async (root) => {
                if (deps.catalogDefinitions?.enabled) await deps.catalogDefinitions.sync(getRequestOwner(), root.path);
              },
            }),
          );
          if (
            result.root_errors.some((e) => e.code === "unknown_project_root") &&
            result.items.length === 0
          ) {
            return textResult(
              {
                error: result.root_errors[0]!.message,
                code: "unknown_project_root",
                root_errors: result.root_errors,
              },
              true,
            );
          }
          return textResult({
            tasks: result.items,
            root_errors: result.root_errors,
            ...(result.tip !== undefined ? { tip: result.tip } : {}),
          });
        }
        case "skills": {
          try {
            let runSkills: string | undefined;
            let checkoutRoot: string | undefined;
            if (runId !== undefined) {
              const meta = await catalogDep(() => store.readRunMeta(getRequestOwner(), runId));
              runSkills = runSkillsDir(store.getWorkspaceDir(runId));
              checkoutRoot = meta.checkout_root;
            }
            const catalog = await catalogDep(() =>
              listSkillsWithOrigin({
                cwd,
                agentDir,
                ...(runSkills !== undefined ? { runSkillsDir: runSkills } : {}),
                ...(checkoutRoot !== undefined ? { checkoutRoot } : {}),
              }),
            );
            return textResult({
              skills: catalog.skills,
              diagnostics: catalog.diagnostics,
            });
          } catch (err) {
            if (runId !== undefined) {
              const mapped = mapStoreLookupError(err, { policy: "run" });
              return textResult({ error: mapped.error, status: mapped.status }, true);
            }
            throw err;
          }
        }
        case "models": {
          const { response, used: result } = await catalogDep(() =>
            buildModelsResponse({
              store,
              cwd,
              catalog: deps.modelCatalog ?? new ModelCatalog({ cwd, owner: getRequestOwner() }),
              projectRootFilter: project_root,
            }),
          );
          if (
            result.root_errors.some((e) => e.code === "unknown_project_root") &&
            result.items.length === 0
          ) {
            return textResult(
              {
                error: result.root_errors[0]!.message,
                code: "unknown_project_root",
                root_errors: result.root_errors,
              },
              true,
            );
          }
          return textResult(response);
        }
        case "mcp_servers":
          return textResult(await catalogDep(() => listProjectMcpCatalog(mcpRoot)));
        case "providers":
          try {
            return textResult(
              await catalogDep(() => inspectProviderReadiness(cwd, providerAuthContext)),
            );
          } catch (err) {
            const mapped = mapProviderAuthError(err);
            return textResult({ error: mapped.body.error, status: mapped.status }, true);
          }
        case "health": {
          const boot_providers = providerBoot
            ? { configured: providerBoot.configured, failures: providerBoot.failures }
            : {
                configured: [] as string[],
                failures: [] as Array<{ providerId: string; code: string; message: string }>,
              };
          let providers_live: { configured: string[]; note: string } = {
            configured: [],
            note: "Live auth inspect — prefer list_catalog with kind providers / sf providers status. boot_providers is Host boot env only and may be empty when CLI credentials are configured.",
          };
          if (providerAuthContext !== undefined) {
            try {
              const status = await catalogDep(() =>
                getAuthStatus(cwd, undefined, providerAuthContext),
              );
              const rows = Array.isArray(status) ? status : [status];
              providers_live = {
                configured: rows.filter((r) => r.configured).map((r) => r.providerId),
                note: providers_live.note,
              };
            } catch {
              /* keep empty */
            }
          }
          const health = {
            ...(await catalogDep(() => manager.getHealthWithDisk())),
            version: PACKAGE_VERSION,
            build_sha: BUILD_SHA,
            toolchain: toolchainHealthMap(),
            stageflow_home: stageflowHomeForDisplay(),
            boot_providers,
            providers_live,
            providers: boot_providers,
          };
          return textResult(await catalogDep(() => ownerHealthView(health, store)));
        }
        default:
          return textResult({ error: `Unknown kind: ${kind}`, status: 400 }, true);
      }
    },
  );

  server.registerTool(
    "get_run",
    {
      description:
        "List runs without runId; poll one run with runId; view: export returns the full export payload.",
      inputSchema: getRunFlatSchema,
    },
    async ({ runId, view, status, since, pipeline, caller_id }) => {
      if (runId === undefined) {
        const filter: ListRunsFilter = {};
        if (status !== undefined) filter.status = status as RunStatus;
        if (since !== undefined) {
          if (!Number.isFinite(Date.parse(since))) {
            return textResult({ error: "since must be a valid date", status: 400 }, true);
          }
          filter.since = since;
        }
        if (pipeline !== undefined) filter.pipeline = pipeline;
        if (caller_id !== undefined) filter.caller_id = caller_id;
        const runs = await catalogDep(() =>
          store.listRuns(getRequestOwner(), filter),
        );
        return textResult({ runs });
      }
      try {
        const detail = await catalogDep(() => store.readRun(getRequestOwner(), runId));
        if (view === "export") {
          return textResult(buildRunExportPayload(detail));
        }
        return textResult({
          ...projectRun(detail),
          run_manifest: redactRunManifestForRead(detail.run_manifest),
          console_url: runConsoleUrl(deps, runId),
        });
      } catch (err) {
        const mapped = mapStoreLookupError(err, { policy: "run" });
        return textResult({ error: mapped.error, status: mapped.status }, true);
      }
    },
  );

  server.registerTool(
    "run_stats",
    {
      description:
        "Count runs by status. group_by is day, week, or pipeline. Buckets use created_at. since defaults to 30 days before until; until defaults to now. timezone is an IANA name (default UTC). Day and week buckets include zeros. Eval runs are left out. A long window or many pipelines is capped.",
      inputSchema: runStatsFlatSchema,
    },
    async (args) => {
      const parsed = runStatsFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 }, true);
      }
      const result = await catalogDep(() => collectRunStats(store, getRequestOwner(), parsed.data, new Date()));
      if (!result.ok) return textResult({ error: result.message, status: 400 }, true);
      return textResult(result.value);
    },
  );

  server.registerTool(
    "validate",
    {
      description:
        "Validate catalog, pipeline, task, draft package, agent definition, eval, or connection recipient. Use kind and preflight: true for pipeline preflight before start_run.",
      inputSchema: validateFlatSchema,
    },
    async (args) => {
      const parsed = validateFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
          true,
        );
      }
      try {
        return await runValidateKind(deps, parsed.data);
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

}
