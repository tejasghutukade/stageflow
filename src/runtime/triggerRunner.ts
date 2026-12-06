import { catalogContextFromStageflow } from "../config/resolveCatalogContext.js";
import { getCatalogScanPaths } from "../config/browseCatalog.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import type { RunStore } from "../runstore/port.js";
import { hostWorkRefusal } from "./hostWorkGate.js";
import type { RunManager, StartRunResult } from "./runManager.js";
import type { TaskFile } from "../types/task.js";
import { findCatalogPathById } from "./triggerCatalog.js";
import {
  findCatalogTrigger,
  triggerStoreId,
} from "../config/triggerCatalog.js";

/**
 * Resolves a trigger id to its `*.trigger.yaml` catalog definition, resolves its
 * `pipeline`/`task` refs to catalog files, and starts a real run through
 * `RunManager.startRun` — the same internal entry point the CLI/MCP/console use.
 * On a successful start, records the fire on the trigger's store row.
 *
 * `task` presence on the trigger definition is the either/or mode switch: a
 * catalog-mode trigger (`task` set) rejects a supplied `options.task`; a
 * dynamic-mode trigger (`task` absent) requires one.
 */
export async function fireTrigger(
  triggerId: string,
  store: RunStore,
  runManager: RunManager,
  options: { cwd?: string; project_root?: string; task?: TaskFile; owner: OwnerScope; dispatchKey?: string },
): Promise<StartRunResult> {
  const blocked = hostWorkRefusal();
  if (blocked) return blocked;
  const bootCwd = options.cwd ?? process.cwd();
  const located = await findCatalogTrigger({
    store,
    bootCwd,
    triggerId,
    projectRootFilter: options.project_root,
  });
  if (!located.ok) {
    return {
      ok: false,
      reason: located.reason,
      status: located.status,
    };
  }
  const { match } = located;
  const trigger = match.definition;

  if (!trigger.enabled) {
    return { ok: false, reason: `Trigger is disabled: ${triggerId}`, status: 409 };
  }

  const suppliedTask = options.task;
  if (trigger.task !== undefined && suppliedTask !== undefined) {
    return {
      ok: false,
      reason: `Trigger "${triggerId}" already has a catalog task "${trigger.task}"; task override is not allowed`,
      status: 422,
      code: "trigger.task_override_not_allowed",
    };
  }
  if (trigger.task === undefined && suppliedTask === undefined) {
    return {
      ok: false,
      reason: `Trigger "${triggerId}" has no catalog task; a task must be supplied when firing`,
      status: 422,
      code: "trigger.task_required",
    };
  }

  const ctx = catalogContextFromStageflow(
    await resolveStageflowContext(match.rootPath),
  );
  const scanPaths = await getCatalogScanPaths(ctx);
  if (!scanPaths) {
    return { ok: false, reason: "No Stageflow catalog found", status: 404 };
  }

  const pipelinePath = await findCatalogPathById(scanPaths.pipelinePaths, trigger.pipeline);
  if (!pipelinePath) {
    return {
      ok: false,
      reason: `Trigger "${triggerId}" references unknown pipeline "${trigger.pipeline}"`,
      status: 400,
    };
  }

  let taskInput: string | TaskFile;
  if (trigger.task !== undefined) {
    const taskPath = await findCatalogPathById(scanPaths.taskPaths, trigger.task);
    if (!taskPath) {
      return {
        ok: false,
        reason: `Trigger "${triggerId}" references unknown task "${trigger.task}"`,
        status: 400,
      };
    }
    taskInput = taskPath;
  } else {
    taskInput = suppliedTask as TaskFile;
  }

  const storeId = triggerStoreId(match.project_root, trigger.id);
  await store.upsertTrigger({
    id: storeId,
    definitionRef: match.definition_ref,
    enabled: trigger.enabled,
  });

  const replayed =
    options.dispatchKey !== undefined
      ? await store.findRunByDispatchKey?.(options.dispatchKey)
      : undefined;

  const started = await runManager.startRun({
    pipeline: pipelinePath,
    task: taskInput,
    projectRoot: match.rootPath,
    owner: options.owner,
    ...(options.dispatchKey !== undefined ? { dispatchKey: options.dispatchKey } : {}),
  });

  if (started.ok && replayed === undefined) {
    await store.recordTriggerFired(storeId, started.runId);
  }

  return started;
}
