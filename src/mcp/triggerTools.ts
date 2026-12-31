import { Effect } from "effect";
import { placed, placeTrigger } from "../config/hostPlacement.js";
import { z } from "zod";
import { runEffect } from "../effect/runEffect.js";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  CatalogPathError,
  catalogPathErrorBody,
  resolveWritableCatalogRoot,
} from "../config/catalogRelativePath.js";
import { createTrigger, parseCreateTriggerBody } from "../config/createTrigger.js";
import { parsePatchTriggerBody, parsePutTriggerBody, updateTriggerDefinition, updateTriggerEnabled } from "../config/updateTrigger.js";
import { readTriggerAdapterStatus } from "../config/triggerAdapterStatus.js";
import { loadCatalogTriggers, type TriggerListItem } from "../config/triggerCatalog.js";
import { writeAudit } from "../logging/audit.js";
import { logger as rootLogger } from "../logging/logger.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import { fireTrigger } from "../runtime/triggerRunner.js";
import { publishChannel } from "../runtime/publishChannel.js";
import { insufficientScopeBody } from "../owner/access.js";
import { callerFileRoot } from "../agents/requestRoot.js";
import { getRequestOwner } from "../owner/context.js";
import { hostAgentStore } from "../runstore/createStore.js";
import { mapStartFailure } from "../server/operatorResults.js";
import {
  callerIdFromRequestAuth,
  getRequestAuth,
} from "../server/requestAuthContext.js";
import {
  fireTriggerTaskFileSchema,
  getTriggerFlatSchema,
  saveTriggerCreateSchema,
  saveTriggerEnabledOnlySchema,
  saveTriggerFlatSchema,
  saveTriggerUpdateFullSchema,
} from "../toolkit/triggerConnectionMemoryToolModes.js";
import { syncCatalogRoots, writeCatalogRoot, writeCatalogTrigger } from "../catalog/syncCatalogRoots.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";

const auditLog = rootLogger.child({ component: "audit" });

function triggerDep<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof CatalogPathError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

function schemaError(message: string) {
  return textResult({ code: "invalid_arguments", message, status: 400 }, true);
}

function findListedTrigger(
  items: TriggerListItem[],
  id: string,
  projectRoot?: string,
): TriggerListItem | { error: string; status: 404 | 409; project_roots?: string[] } {
  if (projectRoot) {
    const found = items.find((item) => item.id === id && item.project_root === projectRoot);
    if (!found) return { error: `Trigger not found: ${id}`, status: 404 };
    return found;
  }
  const matches = items.filter((item) => item.id === id);
  if (matches.length === 0) return { error: `Trigger not found: ${id}`, status: 404 };
  if (matches.length > 1) {
    return {
      error: `Trigger id is ambiguous across catalog roots: ${id}`,
      status: 409,
      project_roots: [...new Set(matches.map((item) => item.project_root))].sort((a, b) =>
        a.localeCompare(b),
      ),
    };
  }
  return matches[0]!;
}

function isEnabledOnlyUpdate(args: Record<string, unknown>): boolean {
  const keys = Object.keys(args).filter((key) => key !== "mode" && args[key] !== undefined);
  return keys.every((key) => key === "id" || key === "enabled" || key === "project_root");
}

export function registerTriggerTools(server: McpServer, deps: McpToolDeps): void {
  const { store, cwd, manager } = deps;

  server.registerTool(
    "publish_channel",
    {
      description:
        "Point a channel (e.g. stable) at a stored pipeline or agent revision; triggers and agents naming the channel " +
        "run it. Without revision, compiles the pipeline's files or takes the agent's current revision. latest is reserved.",
      inputSchema: z.object({
        target: z.string().describe('"pipeline:<path>" or "agent:<id>"'),
        channel: z.string(),
        revision: z.union([z.string(), z.number().int()]).optional().describe("Pipeline hash or agent revision number"),
        project_root: z.string().optional(),
      }),
    },
    async ({ target, channel, revision, project_root }) => {
      let projectRoot: string;
      try {
        projectRoot = await triggerDep(() => callerFileRoot(deps, project_root, true));
      } catch (err) {
        if (err instanceof CatalogPathError) return textResult(catalogPathErrorBody(err), true);
        throw err;
      }
      const separator = target.indexOf(":");
      const kind = separator > 0 ? target.slice(0, separator) : "";
      const value = target.slice(separator + 1).trim();
      if ((kind !== "pipeline" && kind !== "agent") || value.length === 0) {
        return schemaError('target must be "pipeline:<path>" or "agent:<id>"');
      }
      const agents = hostAgentStore(store, deps.artifacts);
      const result = await triggerDep(() =>
        publishChannel(
          {
            store,
            ...(agents ? { agents } : {}),
            ...(deps.agentService
              ? { syncAgent: async (root: string, agentId: string) => { await deps.agentService!.get(root, agentId); } }
              : {}),
          },
          {
            owner: getRequestOwner(),
            target:
              kind === "pipeline"
                ? { kind: "pipeline", projectRoot, pipelineFile: value }
                : { kind: "agent", projectRoot, agentId: value },
            channel,
            ...(revision !== undefined ? { revision } : {}),
          },
        ),
      );
      if (!result.ok) {
        const body = result.code === "insufficient_scope" ? insufficientScopeBody("manage") : { code: result.code, message: result.message };
        return textResult({ ...body, status: result.status }, true);
      }
      const { ok: _ok, ...published } = result;
      return textResult(published);
    },
  );

  server.registerTool(
    "get_trigger",
    {
      description:
        "List catalog triggers without id, or look up one trigger by id. Unknown ids return not_found, never a list.",
      inputSchema: getTriggerFlatSchema,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const parsed = getTriggerFlatSchema.safeParse(args);
      if (!parsed.success) return schemaError(parsed.error.issues[0]?.message ?? "Invalid arguments");
      await triggerDep(() => syncCatalogRoots(deps.catalogDefinitions, store, "triggers"));
      const items = await triggerDep(() => loadCatalogTriggers({ store, bootCwd: cwd }));
      if (parsed.data.id === undefined) {
        const triggers = await Promise.all(
          items.map(async (item) => ({
            ...item,
            adapter_status: await triggerDep(() => readTriggerAdapterStatus(item, store, getRequestOwner())),
          })),
        );
        return textResult({ triggers });
      }
      const { id, project_root } = parsed.data;
      const found = findListedTrigger(items, id, project_root);
      if ("error" in found) {
        return textResult(
          {
            error: found.error,
            status: found.status,
            ...(found.project_roots ? { project_roots: found.project_roots } : {}),
          },
          true,
        );
      }
      return textResult({
        ...found,
        adapter_status: await triggerDep(() => readTriggerAdapterStatus(found, store, getRequestOwner())),
      });
    },
  );

  server.registerTool(
    "fire_trigger",
    {
      description:
        "Fire a catalog trigger by id. Resolves pipeline and task refs and starts a run the same way as start_run. Unknown id is not_found (404). A disabled trigger is 409.",
      inputSchema: z.object({
        id: z.string(),
        project_root: z
          .string()
          .optional()
          .describe("Catalog project root; required when the same trigger id exists in more than one root"),
        task: fireTriggerTaskFileSchema
          .optional()
          .describe(
            "Inline TaskFile, required to fire a dynamic-mode trigger (no catalog task) and rejected for a catalog-mode trigger",
          ),
      }),
    },
    async ({ id, task, project_root }) => {
      const callerId = callerIdFromRequestAuth();
      await triggerDep(() => syncCatalogRoots(deps.catalogDefinitions, store, "triggers"));
      const result = await triggerDep(() =>
        fireTrigger(id, store, manager, {
          cwd,
          task,
          ...(project_root ? { project_root } : {}),
          owner: getRequestOwner(),
        }),
      );
      if (!result.ok) {
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: getRequestAuth()?.surface ?? "mcp",
          action: "trigger_fire",
          outcome: "error",
          error_code: result.code,
        });
        return textResult(
          {
            ...mapStartFailure(result),
            ...(result.status !== undefined ? { status: result.status } : {}),
          },
          true,
        );
      }
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "mcp",
        action: "trigger_fire",
        target_run_id: result.runId,
        outcome: "ok",
      });
      return textResult({
        runId: result.runId,
        ...(result.queued === true
          ? {
              queued: true,
              queuePosition: result.queuePosition,
              ...(result.queuedCode !== undefined
                ? { queuedCode: result.queuedCode }
                : {}),
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "save_trigger",
    {
      description:
        "Create or update a catalog trigger. mode create writes a new *.trigger.yaml. mode update replaces the definition or changes only enabled.",
      inputSchema: saveTriggerFlatSchema,
    },
    async (args) => {
      const parsed = saveTriggerFlatSchema.safeParse(args);
      if (!parsed.success) return schemaError(parsed.error.issues[0]?.message ?? "Invalid arguments");
      const { mode, ...rest } = args;
      await triggerDep(() => syncCatalogRoots(deps.catalogDefinitions, store, "triggers"));
      if (mode === "create") {
        const body = saveTriggerCreateSchema.safeParse(rest);
        if (!body.success) return schemaError(body.error.issues[0]?.message ?? "Invalid arguments");
        const { project_root, ...createBody } = body.data;
        const callerId = callerIdFromRequestAuth();
        let wireRoot;
        try {
          ({ wireRoot } = await triggerDep(() =>
            resolveWritableCatalogRoot({ store, bootCwd: cwd }, project_root),
          ));
        } catch (err) {
          if (err instanceof CatalogPathError) {
            return textResult(catalogPathErrorBody(err), true);
          }
          throw err;
        }

        const filled = await triggerDep(() => placed(store, wireRoot.path, createBody, placeTrigger));
        const givenBody = (filled.ok ? filled.body : createBody) as typeof createBody;
        const createParsed = parseCreateTriggerBody({
          ...givenBody,
          enabled: givenBody.enabled ?? false,
        });
        if ("ok" in createParsed) {
          return textResult({ error: createParsed.error, status: createParsed.status }, true);
        }

        const stageflowCtx = await triggerDep(() => resolveStageflowContext(wireRoot.path));
        if (stageflowCtx.manifestStatus !== "ok") {
          return textResult(
            {
              error: "Project root not found; initialize stageflow.yaml",
              status: 400,
            },
            true,
          );
        }

        const result = await triggerDep(() =>
          writeCatalogRoot(deps.catalogDefinitions, stageflowCtx.projectRoot, () =>
            createTrigger(stageflowCtx.projectRoot, createParsed),
          ),
        );
        if (!result.ok) {
          writeAudit(auditLog, {
            caller_id: callerId,
            surface: getRequestAuth()?.surface ?? "mcp",
            action: "trigger_create",
            outcome: "error",
          });
          return textResult(
            {
              error: result.error,
              status: result.status,
              ...(result.status === 409 ? { code: "trigger_EXISTS" } : {}),
            },
            true,
          );
        }
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: getRequestAuth()?.surface ?? "mcp",
          action: "trigger_create",
          outcome: "ok",
        });
        return textResult({
          ...result.trigger,
          ...(result.warnings !== undefined && result.warnings.length > 0
            ? { warnings: result.warnings }
            : {}),
        });
      }

      if (isEnabledOnlyUpdate(args)) {
        const patchBody = saveTriggerEnabledOnlySchema.safeParse(rest);
        if (!patchBody.success) return schemaError(patchBody.error.issues[0]?.message ?? "Invalid arguments");
        const { id, enabled, project_root } = patchBody.data;
        const patchParsed = parsePatchTriggerBody({ enabled });
        if ("ok" in patchParsed) return textResult({ error: patchParsed.error, status: patchParsed.status }, true);
        const result = await triggerDep(() =>
          writeCatalogTrigger(deps.catalogDefinitions, { store, bootCwd: cwd, triggerId: id, projectRootFilter: project_root }, () =>
            updateTriggerEnabled(cwd, store, getRequestOwner(), id, patchParsed.enabled, {
              projectRootFilter: project_root,
            }),
          ),
        );
        writeAudit(auditLog, {
          caller_id: callerIdFromRequestAuth(),
          surface: getRequestAuth()?.surface ?? "mcp",
          action: "trigger_patch",
          outcome: result.ok ? "ok" : "error",
        });
        return result.ok
          ? textResult(result.trigger)
          : textResult({ error: result.error, status: result.status, ...(result.code ? { code: result.code } : {}) }, true);
      }

      const updateBody = saveTriggerUpdateFullSchema.safeParse(rest);
      if (!updateBody.success) return schemaError(updateBody.error.issues[0]?.message ?? "Invalid arguments");
      const { id, project_root, ...putBody } = updateBody.data;
      const putParsed = parsePutTriggerBody(putBody, id);
      if ("ok" in putParsed) return textResult({ error: putParsed.error, status: putParsed.status }, true);
      const result = await triggerDep(() =>
        writeCatalogTrigger(deps.catalogDefinitions, { store, bootCwd: cwd, triggerId: id, projectRootFilter: project_root }, () =>
          updateTriggerDefinition(cwd, store, getRequestOwner(), id, putParsed, { projectRootFilter: project_root }),
        ),
      );
      writeAudit(auditLog, {
        caller_id: callerIdFromRequestAuth(),
        surface: getRequestAuth()?.surface ?? "mcp",
        action: "trigger_update",
        outcome: result.ok ? "ok" : "error",
      });
      return result.ok ? textResult(result.trigger) : textResult({ error: result.error, status: result.status, ...(result.code ? { code: result.code } : {}) }, true);
    },
  );
}