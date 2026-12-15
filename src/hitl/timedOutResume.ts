import type { RunStore } from "../runstore/port.js";
import { assertResumableStage } from "../runtime/resumeTimedOut.js";
import type { RetryStageResult } from "../runtime/runRetryCoordinator.js";
import { waitKey } from "./controller.js";
import { resumeInProgressReason, type ResumeGuard } from "./answerDelivery.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type TimedOutResumePorts = {
  store: RunStore;
  guard: ResumeGuard;
  retryInFlight: ReadonlySet<string>;
  isRunActive: (runId: string) => boolean;
  ensureResumeTracked: (
    runId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  removeInsertedResume: (runId: string) => void;
  startResume: (
    runProjectRoot: string | undefined,
  ) => Promise<{ ok: boolean; reason?: string }>;
  registerResumeUntrack: (
    runId: string,
    done: Promise<{ ok: boolean; reason?: string }>,
  ) => void;
};

export async function resumeTimedOutWait(
  ports: TimedOutResumePorts,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  options?: { source?: "explicit" | "auto" },
): Promise<RetryStageResult> {
  const resumeKey = waitKey(runId, stageId);
  if (!ports.guard.claim(resumeKey, ports.retryInFlight)) {
    return {
      ok: false,
      reason: resumeInProgressReason(runId, stageId),
      status: 409,
      code: "retry_in_progress",
    };
  }

  let detail;
  try {
    detail = await ports.store.readRun(owner, runId);
  } catch {
    ports.guard.release(resumeKey);
    return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
  }

  const stageSnap = detail.stages.find((s) => s.stage_id === stageId);
  if (!stageSnap) {
    ports.guard.release(resumeKey);
    return { ok: false, reason: `Stage not found: ${stageId}`, status: 404, code: "stage_not_found" };
  }
  const eligibility = assertResumableStage(stageSnap.status, stageSnap.events);
  if (!eligibility.ok) {
    ports.guard.release(resumeKey);
    return { ...eligibility, code: "stage_not_resumable" };
  }

  const latest = await ports.store.getLatestStageExecution(owner, runId, stageId);
  const attemptIndex = latest?.attempt ?? 1;
  if ((options?.source ?? "explicit") === "explicit" && latest !== null) {
    await ports.store.updateStageExecution(owner, runId, stageId, attemptIndex, {
      auto_resume_count: 0,
    });
  }
  const wasActive = ports.isRunActive(runId);
  const tracked = await ports.ensureResumeTracked(runId);
  if (!tracked.ok) {
    ports.guard.release(resumeKey);
    return { ok: false, reason: tracked.reason, status: 409, code: "run_not_retryable" };
  }
  const insertedForResume = !wasActive;

  try {
    const done = ports.startResume(detail.project_root);
    ports.registerResumeUntrack(runId, done);
    const outcome = await done;
    if (!outcome.ok) {
      if (insertedForResume) {
        ports.removeInsertedResume(runId);
      }
      const missingSession =
        outcome.reason !== undefined &&
        outcome.reason.startsWith("missing session to resume");
      return {
        ok: false,
        reason: outcome.reason ?? "timeout resume failed",
        status: missingSession ? 409 : 500,
        code: missingSession ? "resume_session_missing" : "resume_failed",
      };
    }
    return { ok: true, runId, stageId, attemptIndex };
  } finally {
    ports.guard.release(resumeKey);
  }
}
