import type { CatalogDefinitionService } from "../catalog/definitionService.js";
import { explainTaskProjectMismatch, TASK_PROJECT_MISMATCH } from "../config/taskProjectMismatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { STAGEFLOW_CLIENT_HEADER, telemetryOriginFromClientHeader } from "../telemetry/client.js";
import { catalogPathErrorBody, CatalogPathError, resolveCatalogRelativePath, resolveCatalogStartInput } from "../config/catalogRelativePath.js";
import type { RunStore } from "../runstore/port.js";
import { PipelineValidationError } from "../runtime/pipelineValidationError.js";
import { PipelinePreflightError } from "../runtime/pipelineRunner.js";
import type { AbandonStageResult, CancelRunResult, DeleteRunResult, GcRunsResult, RunManager } from "../runtime/runManager.js";
import { isTaskFile } from "../runtime/taskInput.js";
import { findTokenShapedField, tokenRejectedPayload } from "../runtime/startPayload.js";
import { parseAskOperatorAnswer } from "../tools/askOperator.js";
import type { TaskFile } from "../types/task.js";
import { saveRunCatalog } from "../runread/saveRunCatalog.js";
import { mapRetryStageFailure, mapStartFailure, mapStoreLookupError } from "./operatorResults.js";
import { writeAudit, type AuditRecord } from "../logging/audit.js";
import type { OperatorActor } from "../types/operatorActor.js";
import { requestOperatorActor } from "./operatorActor.js";
import { getRequestOwner } from "../owner/context.js";
import { callerIdFromRequestAuth, getRequestAuth } from "./requestAuthContext.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json, decodePathSegment } from "./routeSupport.js";
import type { Logger } from "../logging/logger.js";

export async function handleRunControlRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; manager: RunManager; cwd: string; auditLog: Logger; catalogDefinitions?: CatalogDefinitionService },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, manager, cwd, auditLog } = deps;
  const operator = (): OperatorActor => requestOperatorActor("rest", req.headers);
  const audit = (
    actor: OperatorActor,
    action: string,
    result: { ok: boolean; code?: string },
    runId: string | undefined,
    stageId?: string,
  ): void => {
    const record: AuditRecord = {
      caller_id: actor.caller_id,
      surface: actor.surface,
      ...(actor.client ? { client: actor.client } : {}),
      action,
      ...(runId !== undefined ? { target_run_id: runId } : {}),
      ...(stageId !== undefined ? { target_stage_id: stageId } : {}),
      outcome: result.ok ? "ok" : "error",
      ...(!result.ok && result.code !== undefined ? { error_code: result.code } : {}),
    };
    writeAudit(auditLog, record);
  };
  if (method === "POST" && pathname === "/api/runs") {
    const body = (await runsGetCall(() => readJsonBody(req))) as Record<string, unknown>;
    const tokenField = findTokenShapedField(body);
    if (tokenField !== undefined) {
      json(res, 400, tokenRejectedPayload(tokenField));
      return true;
    }
    const typed = body as {
      task?: string | TaskFile;
      pipeline?: string;
      project_root?: string;
      checkoutOverride?: string;
      skipGates?: boolean;
      gitSha?: string;
      ciPrUrl?: string;
      ciJobUrl?: string;
      skills?: Record<string, Record<string, string>>;
    };
    if (
      typeof typed.pipeline !== "string" ||
      !typed.pipeline.trim() ||
      typed.task === undefined
    ) {
      json(res, 400, { error: "task and pipeline are required" });
      return true;
    }
    if (typeof typed.task !== "string" && !isTaskFile(typed.task)) {
      json(res, 400, {
        error:
          "task must be a path string or TaskFile object (id and goal required)",
      });
      return true;
    }
    if (
      typed.checkoutOverride !== undefined &&
      typeof typed.checkoutOverride !== "string"
    ) {
      json(res, 400, { error: "checkoutOverride must be a string" });
      return true;
    }
    if (typed.skipGates !== undefined && typeof typed.skipGates !== "boolean") {
      json(res, 400, { error: "skipGates must be a boolean" });
      return true;
    }
    for (const field of ["gitSha", "ciPrUrl", "ciJobUrl"] as const) {
      if (typed[field] !== undefined && typeof typed[field] !== "string") {
        json(res, 400, { error: `${field} must be a string` });
        return true;
      }
    }
    let wireRoot;
    let roots;
    try {
      ({ wireRoot, roots } = await runsGetCall(() => resolveCatalogStartInput(
        { store, bootCwd: cwd },
        typed.project_root,
      )));
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const wireProjectRoot = wireRoot.project_root;
    let pipelinePath = typed.pipeline.trim();
    let taskInput: string | TaskFile = typed.task;
    let checkoutOverride: string | undefined;
    try {
      pipelinePath = resolveCatalogRelativePath({
        inputPath: pipelinePath,
        projectRoot: wireProjectRoot,
        roots,
        fieldName: "pipeline",
      }).absolutePath;
      if (typeof typed.task === "string") {
        taskInput = resolveCatalogRelativePath({
          inputPath: typed.task,
          projectRoot: wireProjectRoot,
          roots,
          fieldName: "task",
        }).absolutePath;
      }
      if (typed.checkoutOverride !== undefined) {
        checkoutOverride = resolveCatalogRelativePath({
          inputPath: typed.checkoutOverride,
          projectRoot: wireProjectRoot,
          roots,
          fieldName: "checkout",
        }).absolutePath;
      }
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    let result: Awaited<ReturnType<typeof manager.startRun>>;
    const callerId = callerIdFromRequestAuth();
    try {
      result = await runsGetCall(() => manager.startRun({
        task: taskInput,
        pipeline: pipelinePath,
        projectRoot: wireRoot.path,
        ...(checkoutOverride !== undefined
          ? { checkoutOverride }
          : {}),
        ...(typed.skipGates !== undefined ? { skipGates: typed.skipGates } : {}),
        ...(typed.gitSha !== undefined ? { gitSha: typed.gitSha } : {}),
        ...(typed.ciPrUrl !== undefined ? { ciPrUrl: typed.ciPrUrl } : {}),
        ...(typed.ciJobUrl !== undefined ? { ciJobUrl: typed.ciJobUrl } : {}),
        ...(typed.skills !== undefined ? { skills: typed.skills } : {}),
        callerId,
        origin: telemetryOriginFromClientHeader(
          req.headers[STAGEFLOW_CLIENT_HEADER],
        ),
        owner: getRequestOwner(),
      }));
    } catch (err) {
      if (err instanceof PipelineValidationError) {
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: getRequestAuth()?.surface ?? "rest",
          action: "start_run",
          outcome: "error",
          error_code: "pipeline_validation",
        });
        json(res, 400, {
          error: "Pipeline validation failed",
          validation: err.result,
        });
        return true;
      }
      if (err instanceof PipelinePreflightError) {
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: getRequestAuth()?.surface ?? "rest",
          action: "start_run",
          outcome: "error",
          error_code: err.code,
        });
        json(res, 400, err.toNetworkBody());
        return true;
      }
      throw err;
    }
    if (!result.ok) {
      const taskPath = result.code === "task_not_found" && typeof typed.task === "string" ? typed.task : undefined;
      // The task may be in another of the caller's projects, which is a different mistake.
      const mismatch = taskPath === undefined
        ? undefined
        : await runsGetCall(() => explainTaskProjectMismatch({ roots, pipelineRoot: wireRoot, taskPath, pipelinePath }));
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "start_run",
        outcome: "error",
        error_code: mismatch ? TASK_PROJECT_MISMATCH : result.code,
      });
      const failure = mapStartFailure(result);
      if (mismatch) {
        json(res, 400, { ...failure, error: mismatch, code: TASK_PROJECT_MISMATCH });
        return true;
      }
      json(res, result.status ?? 500, taskPath === undefined
        ? failure
        : { ...failure, error: `Task not found: ${taskPath}` });
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "rest",
      action: "start_run",
      target_run_id: result.runId,
      outcome: "ok",
    });
    json(res, 202, {
      runId: result.runId,
      project_root: wireRoot.project_root,
      project_path: wireRoot.path,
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
    return true;
  }

  if (method === "POST" && pathname.match(/^\/api\/runs\/[^/]+\/rerun$/)) {
    const runId = decodePathSegment(pathname.split("/")[3] ?? "");
    const body = (await runsGetCall(() => readJsonBody(req))) as {
      pinned?: boolean;
    };
    if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
      json(res, 400, { error: "pinned must be a boolean" });
      return true;
    }
    const callerId = callerIdFromRequestAuth();
    const result = await runsGetCall(() => manager.rerun(runId, {
      ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
      callerId,
      origin: telemetryOriginFromClientHeader(
        req.headers[STAGEFLOW_CLIENT_HEADER],
      ),
      owner: getRequestOwner(),
    }));
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "rerun",
        target_run_id: runId,
        outcome: "error",
        error_code: result.code,
      });
      json(res, result.status ?? 500, mapStartFailure(result));
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "rest",
      action: "rerun",
      target_run_id: result.runId,
      outcome: "ok",
    });
    json(res, 202, { runId: result.runId });
    return true;
  }

  const answerMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/answer$/,
  );
  if (method === "POST" && answerMatch) {
    const runId = decodePathSegment(answerMatch[1] ?? "");
    const stageId = decodePathSegment(answerMatch[2] ?? "");
    let answer;
    try {
      answer = parseAskOperatorAnswer(await runsGetCall(() => readJsonBody(req)));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
      return true;
    }

    const actor = operator();
    const result = await runsGetCall(() => manager.deliverAnswer(runId, stageId, answer, actor));
    audit(actor, "answer_gate", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status, { error: result.reason });
      return true;
    }
    json(res, 202, {
      ok: true,
      ...(result.verification !== undefined
        ? { verification: result.verification }
        : {}),
    });
    return true;
  }

  const feedbackDecisionMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/feedback-decision$/,
  );
  if (method === "POST" && feedbackDecisionMatch) {
    const runId = decodePathSegment(feedbackDecisionMatch[1] ?? "");
    const stageId = decodePathSegment(feedbackDecisionMatch[2] ?? "");
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      json(res, 400, { error: "Body must be a JSON object" });
      return true;
    }
    const raw = body as {
      decision?: unknown;
      loopId?: unknown;
      reason?: unknown;
    };
    if (
      raw.decision !== "extend" &&
      raw.decision !== "continue" &&
      raw.decision !== "abandon"
    ) {
      json(res, 400, {
        error: "decision must be extend, continue, or abandon",
      });
      return true;
    }
    if (raw.loopId !== undefined && typeof raw.loopId !== "string") {
      json(res, 400, { error: "loopId must be a string" });
      return true;
    }
    if (raw.reason !== undefined && typeof raw.reason !== "string") {
      json(res, 400, { error: "reason must be a string" });
      return true;
    }
    const actor = operator();
    const result = await runsGetCall(() => manager.decideFeedbackLoop(runId, stageId, {
      decision: raw.decision as "extend" | "continue" | "abandon",
      ...(raw.loopId !== undefined ? { loopId: raw.loopId as string } : {}),
      ...(raw.reason !== undefined ? { reason: raw.reason as string } : {}),
    }, actor));
    audit(actor, "decide_feedback_loop", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status ?? 500, { error: result.reason });
      return true;
    }
    json(res, 202, {
      ok: true,
      effect: result.effect,
      loopId: result.loopId,
    });
    return true;
  }

  const retryMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/retry$/,
  );
  if (method === "POST" && retryMatch) {
    await runsGetCall(() => readJsonBody(req));
    const runId = decodePathSegment(retryMatch[1] ?? "");
    const stageId = decodePathSegment(retryMatch[2] ?? "");
    const actor = operator();
    const result = await runsGetCall(() => manager.retryStage(runId, stageId, {
      awaitRoot: false,
    }, actor));
    audit(actor, "retry_stage", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status ?? 500, mapRetryStageFailure(result));
      return true;
    }
    json(res, 202, {
      runId: result.runId,
      stageId: result.stageId,
      attemptIndex: result.attemptIndex,
    });
    return true;
  }

  const resumeMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/resume$/,
  );
  if (method === "POST" && resumeMatch) {
    await runsGetCall(() => readJsonBody(req));
    const runId = decodePathSegment(resumeMatch[1] ?? "");
    const stageId = decodePathSegment(resumeMatch[2] ?? "");
    const actor = operator();
    const result = await runsGetCall(() => manager.resumeTimedOutStage(runId, stageId, undefined, actor));
    audit(actor, "resume_stage", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status ?? 500, mapRetryStageFailure(result));
      return true;
    }
    json(res, 202, {
      runId: result.runId,
      stageId: result.stageId,
      attemptIndex: result.attemptIndex,
    });
    return true;
  }

  const recoverMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/recovery$/,
  );
  if (method === "POST" && recoverMatch) {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const guidance =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as { guidance?: unknown }).guidance
        : undefined;
    if (guidance !== undefined && typeof guidance !== "string") {
      json(res, 400, { error: "guidance must be a string" });
      return true;
    }
    const runId = decodePathSegment(recoverMatch[1] ?? "");
    const stageId = decodePathSegment(recoverMatch[2] ?? "");
    const actor = operator();
    const result = await runsGetCall(() =>
      manager.recoverManualStage(runId, stageId, guidance, { awaitRoot: false }, actor),
    );
    audit(actor, "recover_stage", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status ?? 500, mapRetryStageFailure(result));
      return true;
    }
    json(res, 202, {
      runId: result.runId,
      stageId: result.stageId,
      attemptIndex: result.attemptIndex,
    });
    return true;
  }

  const stopRecoveryMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/recovery\/stop$/,
  );
  if (method === "POST" && stopRecoveryMatch) {
    await runsGetCall(() => readJsonBody(req));
    const runId = decodePathSegment(stopRecoveryMatch[1] ?? "");
    const stageId = decodePathSegment(stopRecoveryMatch[2] ?? "");
    const actor = operator();
    const result = await runsGetCall(() => manager.stopManualRecovery(runId, stageId, actor));
    audit(actor, "stop_recovery", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status ?? 500, { error: result.reason });
      return true;
    }
    json(res, 202, result);
    return true;
  }

  const abandonMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/abandon$/,
  );
  if (method === "POST" && abandonMatch) {
    await runsGetCall(() => readJsonBody(req));
    const runId = decodePathSegment(abandonMatch[1] ?? "");
    const stageId = decodePathSegment(abandonMatch[2] ?? "");
    const actor = operator();
    const result = await runsGetCall(() => manager.abandonStage(runId, stageId, actor));
    audit(actor, "abandon_stage", result, runId, stageId);
    if (!result.ok) {
      json(res, result.status ?? 500, {
        error: (result as Extract<AbandonStageResult, { ok: false }>).reason,
      });
      return true;
    }
    json(res, 202, {
      ok: true,
      runId: result.runId,
      stageId: result.stageId,
    });
    return true;
  }

  const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (method === "POST" && cancelMatch) {
    const body = (await runsGetCall(() => readJsonBody(req))) as { reason?: unknown };
    const runId = decodePathSegment(cancelMatch[1] ?? "");
    if (typeof body.reason !== "string" || body.reason.trim().length === 0) {
      json(res, 400, { error: "Cancel reason is required" });
      return true;
    }
    const reason = body.reason;
    const actor = operator();
    const result = await runsGetCall(() => manager.cancelRun(runId, reason, actor));
    audit(actor, "cancel_run", result, runId);
    if (!result.ok) {
      json(res, result.status ?? 500, {
        error: (result as Extract<CancelRunResult, { ok: false }>).reason,
      });
      return true;
    }
    json(res, 202, {
      ok: true,
      runId: result.runId,
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/runs/gc") {
    const body = (await runsGetCall(() => readJsonBody(req))) as { execute?: unknown };
    const execute = body.execute === true;
    const actor = operator();
    const result = await runsGetCall(() => manager.gcRuns({ execute, channel: "rest" }));
    // A dry run changes nothing. GC spans runs, so the record names none.
    if (execute) audit(actor, "gc_runs", result, undefined);
    if (!result.ok) {
      json(res, result.status ?? 500, {
        error: (result as Extract<GcRunsResult, { ok: false }>).reason,
      });
      return true;
    }
    json(res, 200, {
      slimmed: result.slimmed,
      purged: result.purged,
      bareCachesEvicted: result.bareCachesEvicted,
    });
    return true;
  }

  const saveCatalogMatch = pathname.match(/^\/api\/runs\/([^/]+)\/save-catalog$/);
  if (method === "POST" && saveCatalogMatch) {
    const runId = decodePathSegment(saveCatalogMatch[1] ?? "");
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const record =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const parsed: {
      pipeline_path?: string;
      task_path?: string;
      project_root?: string;
    } = {};
    if (typeof record.pipeline_path === "string") parsed.pipeline_path = record.pipeline_path;
    if (typeof record.task_path === "string") parsed.task_path = record.task_path;
    if (typeof record.project_root === "string") parsed.project_root = record.project_root;
    try {
      const result = await runsGetCall(() =>
        saveRunCatalog(store, getRequestOwner(), runId, parsed, {
          bootCwd: cwd,
          ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}),
        }),
      );
      if (!result.ok) {
        const { ok: _ok, status, ...failure } = result;
        json(res, status, failure);
        return true;
      }
      json(res, 201, result);
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  const deleteMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (method === "DELETE" && deleteMatch) {
    const runId = decodePathSegment(deleteMatch[1] ?? "");
    const forceParam = url.searchParams.get("force");
    const force = forceParam === "true" || forceParam === "1";
    const actor = operator();
    const result = await runsGetCall(() => manager.deleteRun(runId, {
      force,
      channel: "rest",
      actor,
    }));
    audit(actor, "delete_run", result, runId);
    if (!result.ok) {
      json(res, result.status ?? 500, {
        error: (result as Extract<DeleteRunResult, { ok: false }>).reason,
      });
      return true;
    }
    json(res, 200, {
      ok: true,
      runId: result.runId,
    });
    return true;
  }

  return false;
}
