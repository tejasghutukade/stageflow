import { Effect } from "effect";
import { z } from "zod";
import { runEffect } from "../effect/runEffect.js";
import { CatalogSourceError } from "../config/catalogSource.js";
import { PipelineValidationError } from "../runtime/pipelineValidationError.js";
import { PipelinePreflightError } from "../runtime/pipelineRunner.js";
import {
  catalogPathErrorBody,
  CatalogPathError,
  resolveCatalogRelativePath,
  resolveCatalogStartInput,
} from "../config/catalogRelativePath.js";
import { readYamlObject } from "../config/readYamlObject.js";
import { explainTaskProjectMismatch, TASK_PROJECT_MISMATCH } from "../config/taskProjectMismatch.js";
import { writeAudit } from "../logging/audit.js";
import { logger as rootLogger } from "../logging/logger.js";
import {
  EnvelopeRefError,
  resolveEnvelopeRefsToTask,
} from "../runtime/resolveEnvelopeRef.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import { isTerminalProjection, isWaitingProjection, waitRun } from "../runread/waitRun.js";
import { mapStartFailure } from "../server/operatorResults.js";
import { getRequestOwner } from "../owner/context.js";
import {
  callerIdFromRequestAuth,
  getRequestAuth,
} from "../server/requestAuthContext.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";
import { runConsoleUrl, workspaceWireRootDefault } from "./writeTarget.js";
import { startRunFlatSchema, taskFileSchema } from "../toolkit/runToolModes.js";
import {
  findTokenShapedField,
  pickCheckoutOverride,
  tokenRejectedPayload,
} from "../runtime/startPayload.js";

const auditLog = rootLogger.child({ component: "audit" });

function startRunDep<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof PipelineValidationError ||
        cause instanceof PipelinePreflightError ||
        cause instanceof CatalogSourceError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

export async function runStartRun(deps: McpToolDeps, args: unknown, requestSignal?: AbortSignal) {
  const { manager, store } = deps;
  const parsedFlat = startRunFlatSchema.safeParse(args);
  if (!parsedFlat.success) {
    return textResult(
      { error: parsedFlat.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
      true,
    );
  }
  const flat = parsedFlat.data;
  if (flat.from_run !== undefined) {
    const fromRun = flat.from_run;
    const callerId = callerIdFromRequestAuth();
    const result = await startRunDep(() =>
      manager.rerun(fromRun, {
        ...(flat.pinned !== undefined ? { pinned: flat.pinned } : {}),
        callerId,
        origin: "mcp",
        owner: getRequestOwner(),
      }),
    );
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "mcp",
        action: "rerun",
        target_run_id: flat.from_run,
        outcome: "error",
        ...(result.code !== undefined ? { error_code: result.code } : {}),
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
      action: "rerun",
      target_run_id: result.runId,
      outcome: "ok",
    });
    return textResult({ runId: result.runId });
  }
  if (flat.stage !== undefined) {
    const { stage, project_root, task_path, task, envelope_ref, checkout, model, blocking, timeout_ms } = flat;
    let taskInput: string | z.infer<typeof taskFileSchema> | undefined = task_path ?? task;
    if (envelope_ref) {
      try {
        taskInput = await startRunDep(() => resolveEnvelopeRefsToTask(store, getRequestOwner(), envelope_ref, checkout));
      } catch (err) {
        if (err instanceof EnvelopeRefError) {
          return textResult({ error: err.message, status: err.status }, true);
        }
        throw err;
      }
    }
    if (taskInput === undefined) {
      return textResult(
        { error: "Exactly one of task_path, task, or envelope_ref is required" },
        true,
      );
    }
    let stageBody: Record<string, unknown>;
    let stageProjectRoot: string | undefined;
    if (typeof stage === "string") {
      if (!stage.trim()) {
        return textResult({ error: "stage is required" }, true);
      }
      let absPath = "";
      try {
        const stageWireRoot = await workspaceWireRootDefault(deps, project_root, [
          typeof task_path === "string" ? task_path : undefined,
          stage,
        ]);
        const { wireRoot, roots } = await startRunDep(() =>
          resolveCatalogStartInput({ store: deps.store, bootCwd: deps.cwd }, stageWireRoot),
        );
        stageProjectRoot = wireRoot.path;
        absPath = resolveCatalogRelativePath({
          inputPath: stage,
          projectRoot: wireRoot.project_root,
          roots,
          fieldName: "stage",
        }).absolutePath;
      } catch (err) {
        if (err instanceof CatalogPathError) {
          return textResult(catalogPathErrorBody(err), true);
        }
        throw err;
      }
      try {
        stageBody = await startRunDep(() => readYamlObject(absPath));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return textResult({ error: `Failed to read stage file: ${message}` }, true);
      }
    } else {
      stageBody = stage;
    }
    if (typeof stageBody.id !== "string" || !stageBody.id.trim()) {
      return textResult({ error: "stage.id is required" }, true);
    }
    const stageId = stageBody.id;
    const effectiveStageBody = model !== undefined ? { ...stageBody, model } : stageBody;
    const pipelineDef: InlinePipelineDefinition = {
      id: `standalone-${stageId}`,
      stages: [effectiveStageBody],
    };
    let stageResult;
    try {
      stageResult = await startRunDep(() =>
        manager.startRun({
          pipeline: pipelineDef,
          task: taskInput,
          ...(stageProjectRoot !== undefined ? { projectRoot: stageProjectRoot } : {}),
          origin: "mcp",
          owner: getRequestOwner(),
        }),
      );
    } catch (err) {
      if (err instanceof PipelineValidationError) {
        return textResult({ error: "Stage validation failed", validation: err.result }, true);
      }
      throw err;
    }
    if (!stageResult.ok) {
      const { ok: _ok, reason, ...rest } = stageResult;
      return textResult({ error: reason, ...rest }, true);
    }
    const runId = stageResult.runId;
    if (!blocking) {
      return textResult({ runId, stageId });
    }
    const signals = [requestSignal, deps.waitSignal].filter((s): s is AbortSignal => s !== undefined);
    const waited = await startRunDep(() =>
      waitRun({
        store,
        owner: getRequestOwner(),
        runId,
        timeoutMs: timeout_ms,
        until: "any",
        ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
      }),
    );
    if (!waited.ok) {
      if (waited.code === "aborted" && deps.waitSignal?.aborted === true) {
        return textResult(
          { error: "Host is shutting down", status: 503, code: "host_shutting_down" },
          true,
        );
      }
      return textResult(
        {
          error: waited.error,
          ...(waited.status !== undefined ? { status: waited.status } : {}),
          ...(waited.code !== undefined ? { code: waited.code } : {}),
        },
        true,
      );
    }
    const stageProjection = waited.run.stages.find((s) => s.stage_id === stageId);
    if (isTerminalProjection(waited.run)) {
      return textResult({
        runId,
        stageId,
        status: waited.run.status === "cancelled" ? "cancelled" : "completed",
        envelope: stageProjection?.envelope ?? null,
      });
    }
    if (isWaitingProjection(waited.run)) {
      return textResult({
        runId,
        stageId,
        status: "needs_input",
        pending_prompt: stageProjection?.pending_prompt,
        waiting_kind: waited.run.waiting_kind,
        waiting_prompt_id: waited.run.waiting_prompt_id,
        waiting_summary: waited.run.waiting_summary,
      });
    }
    return textResult({ runId, stageId, status: "timeout" });
  }
  const tokenField = findTokenShapedField(flat);
  if (tokenField !== undefined) {
    return textResult(tokenRejectedPayload(tokenField), true);
  }
  const {
    pipeline,
    task_path,
    task,
    project_root,
    checkout,
    checkout_override,
    skip_gates,
    git_sha,
    ci_pr_url,
    ci_job_url,
    skills,
  } = flat;
  if (pipeline === undefined) {
    return textResult({ error: "pipeline is required" }, true);
  }
  if (typeof pipeline === "string" && !pipeline.trim()) {
    return textResult({ error: "pipeline is required" }, true);
  }
  const taskInput = task_path ?? task;
  if (taskInput === undefined) {
    return textResult({ error: "Exactly one of task_path or task is required" }, true);
  }
  let wireRoot;
  let roots;
  try {
    const startWireRoot = await workspaceWireRootDefault(deps, project_root, [
      typeof pipeline === "string" ? pipeline : undefined,
      typeof task_path === "string" ? task_path : undefined,
    ]);
    ({ wireRoot, roots } = await startRunDep(() =>
      resolveCatalogStartInput({ store: deps.store, bootCwd: deps.cwd }, startWireRoot),
    ));
  } catch (err) {
    if (err instanceof CatalogPathError) {
      return textResult(catalogPathErrorBody(err), true);
    }
    throw err;
  }
  const wireProjectRoot = wireRoot.project_root;
  let resolvedPipeline: typeof pipeline = pipeline;
  let resolvedTask: typeof taskInput = taskInput;
  let resolvedCheckout: string | undefined;
  try {
    if (typeof pipeline === "string") {
      resolvedPipeline = resolveCatalogRelativePath({
        inputPath: pipeline,
        projectRoot: wireProjectRoot,
        roots,
        fieldName: "pipeline",
      }).absolutePath;
    }
    if (typeof task_path === "string") {
      resolvedTask = resolveCatalogRelativePath({
        inputPath: task_path,
        projectRoot: wireProjectRoot,
        roots,
        fieldName: "task_path",
      }).absolutePath;
    }
    const rawCheckout = pickCheckoutOverride({ checkout, checkout_override });
    if (rawCheckout !== undefined) {
      resolvedCheckout = resolveCatalogRelativePath({
        inputPath: rawCheckout,
        projectRoot: wireProjectRoot,
        roots,
        fieldName: "checkout",
      }).absolutePath;
    }
  } catch (err) {
    if (err instanceof CatalogPathError) {
      return textResult(catalogPathErrorBody(err), true);
    }
    throw err;
  }
  const callerId = callerIdFromRequestAuth();
  let result;
  try {
    result = await startRunDep(() =>
      manager.startRun({
        pipeline: resolvedPipeline,
        task: resolvedTask,
        projectRoot: wireRoot.path,
        ...(resolvedCheckout !== undefined ? { checkoutOverride: resolvedCheckout } : {}),
        ...(skip_gates !== undefined ? { skipGates: skip_gates } : {}),
        ...(git_sha !== undefined ? { gitSha: git_sha } : {}),
        ...(ci_pr_url !== undefined ? { ciPrUrl: ci_pr_url } : {}),
        ...(ci_job_url !== undefined ? { ciJobUrl: ci_job_url } : {}),
        ...(skills !== undefined ? { skills } : {}),
        callerId,
        origin: "mcp",
        owner: getRequestOwner(),
      }),
    );
  } catch (err) {
    if (err instanceof PipelineValidationError) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "mcp",
        action: "start_run",
        outcome: "error",
        error_code: "pipeline_validation",
      });
      return textResult({ error: "Pipeline validation failed", validation: err.result }, true);
    }
    if (err instanceof PipelinePreflightError) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "mcp",
        action: "start_run",
        outcome: "error",
        error_code: err.code,
      });
      return textResult(err.toNetworkBody(), true);
    }
    throw err;
  }
  if (!result.ok) {
    // The task may be in another of the caller's projects, which is a different mistake.
    const mismatch =
      result.code === "task_not_found" && typeof task_path === "string" && typeof resolvedPipeline === "string"
        ? await startRunDep(() =>
            explainTaskProjectMismatch({ roots, pipelineRoot: wireRoot, taskPath: task_path, pipelinePath: resolvedPipeline }),
          )
        : undefined;
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "mcp",
      action: "start_run",
      outcome: "error",
      error_code: mismatch ? TASK_PROJECT_MISMATCH : result.code,
    });
    const { ok: _ok, reason, ...rest } = result;
    if (mismatch) {
      return textResult({ ...rest, error: mismatch, code: TASK_PROJECT_MISMATCH, status: 400 }, true);
    }
    return textResult({ error: reason, ...rest }, true);
  }
  writeAudit(auditLog, {
    caller_id: callerId,
    surface: getRequestAuth()?.surface ?? "mcp",
    action: "start_run",
    target_run_id: result.runId,
    outcome: "ok",
  });
  return textResult({
    runId: result.runId,
    project_root: wireRoot.project_root,
    project_path: wireRoot.path,
    console_url: runConsoleUrl(deps, result.runId),
    ...(result.queued === true
      ? {
          queued: true,
          queuePosition: result.queuePosition,
          ...(result.queuedCode !== undefined ? { queuedCode: result.queuedCode } : {}),
        }
      : {}),
  });
}