import { catalogContextFromStageflow } from "../config/resolveCatalogContext.js";
import { getCatalogScanPaths } from "../config/browseCatalog.js";
import { runWithOwner } from "../owner/context.js";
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
import { capabilityDisabledBody, disabledTriggerCapability } from "../server/hostCapabilities.js";

/**
 * Resolves a trigger id to its `*.trigger.yaml` catalog definition, resolves its
 * `pipeline`/`task` refs to catalog files, and starts a real run through
 * `RunManager.startRun` — the same internal entry point the CLI/MCP/console use.
 * On a successful start, records the fire on the trigger's store row.
 *
 * `revision` or `channel` on the definition starts the run from that stored pipeline revision;
 * when it isn't stored, the fire is recorded as failed with `trigger.revision_not_found`.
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
  const { owner } = options;
  const blocked = hostWorkRefusal();
  if (blocked) return blocked;
  const bootCwd = options.cwd ?? process.cwd();
  const located = await findCatalogTrigger({
    owner,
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

  const off = disabledTriggerCapability(trigger);
  if (off !== undefined) {
    const body = capabilityDisabledBody(off);
    return { ok: false, reason: body.error, status: 403, code: body.code, capability: off };
  }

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
  const scanPaths = await runWithOwner(owner, () => getCatalogScanPaths(ctx));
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
  await store.upsertTrigger(owner, {
    id: storeId,
    definitionRef: match.definition_ref,
    enabled: trigger.enabled,
  });

  const replayed =
    options.dispatchKey !== undefined
      ? await store.findRunByDispatchKey?.(owner, options.dispatchKey)
      : undefined;

  const revision =
    trigger.revision !== undefined
      ? { hash: trigger.revision }
      : trigger.channel !== undefined
        ? { channel: trigger.channel }
        : undefined;
  const started = await runManager.startRun({
    pipeline: pipelinePath,
    task: taskInput,
    projectRoot: match.rootPath,
    owner: options.owner,
    ...(options.dispatchKey !== undefined ? { dispatchKey: options.dispatchKey } : {}),
    ...(revision !== undefined ? { revision } : {}),
  });

  if (started.ok && replayed === undefined) {
    await store.recordTriggerFired(owner, storeId, started.runId);
  }
  if (!started.ok && started.code === "revision.not_found") {
    const failure = {
      ok: false as const,
      reason: `Trigger "${triggerId}": ${started.reason}`,
      status: started.status,
      code: "trigger.revision_not_found" as const,
    };
    await store.recordTriggerFireFailed(owner, storeId, { code: failure.code, message: failure.reason });
    return failure;
  }

  return started;
}
