import type { OpaqueAnswer } from "../agent/port.js";
import { logger as rootLogger, type Logger } from "../logging/logger.js";
import type { RunStore } from "../runstore/port.js";
import type { StageExecutionMode } from "../runtime/stageConcurrency.js";
import {
  waitKey,
  type DeliverAnswerResult,
  type StageHitlController,
} from "./controller.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export function resumeInProgressReason(runId: string, stageId: string): string {
  return `Resume already in progress for run ${runId} stage ${stageId}`;
}

export class ResumeGuard {
  private readonly inFlight = new Set<string>();

  claim(key: string, alsoBlockedBy?: ReadonlySet<string>): boolean {
    if (this.inFlight.has(key) || alsoBlockedBy?.has(key) === true) {
      return false;
    }
    this.inFlight.add(key);
    return true;
  }

  release(key: string): void {
    this.inFlight.delete(key);
  }
}

export const RESUME_ACK_MS = 2000;

export type AnswerResumeAdapterResult = {
  ok: boolean;
  reason?: string;
  verification?: "failed_retrying";
};

export type AnswerDeliveryPorts = {
  store: RunStore;
  hitl: StageHitlController;
  guard: ResumeGuard;
  executionMode: StageExecutionMode;
  resumeAckMs?: number;
  logger?: Logger;
  isRunActive: (runId: string) => boolean;
  ensureResumeTracked: (
    runId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  removeInsertedResume: (runId: string) => void;
  notifyGateClosed: (runId: string, stageId: string) => void;
  registerResumeUntrack: (
    runId: string,
    done: Promise<AnswerResumeAdapterResult>,
  ) => void;
  /** `inprocess` mode: whether this stage's loop runs in a stage worker. Defaults to `executionMode === "process"`. */
  runsInWorker?: () => Promise<boolean>;
  resumeViaSubprocess: () => Promise<AnswerResumeAdapterResult>;
  reconstructAndContinue: () => Promise<AnswerResumeAdapterResult>;
};

export async function deliverOperatorAnswer(
  ports: AnswerDeliveryPorts,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  opaqueAnswer: OpaqueAnswer,
): Promise<DeliverAnswerResult> {
  const resumeKey = waitKey(runId, stageId);
  const isLive =
    ports.executionMode !== "process" &&
    ports.hitl.hasLiveWait(runId, stageId);
  if (!isLive) {
    if (!ports.guard.claim(resumeKey)) {
      return {
        ok: false,
        reason: resumeInProgressReason(runId, stageId),
        status: 409,
      };
    }
  }

  let detail;
  try {
    detail = await ports.store.readRun(owner, runId);
  } catch {
    if (!isLive) ports.guard.release(resumeKey);
    return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
  }

  const stageSnap = detail.stages.find((s) => s.stage_id === stageId);
  if (!stageSnap) {
    if (!isLive) ports.guard.release(resumeKey);
    return {
      ok: false,
      reason: `Stage not found: ${stageId}`,
      status: 404,
    };
  }
  if (stageSnap.status !== "waiting_for_input") {
    if (!isLive) ports.guard.release(resumeKey);
    return {
      ok: false,
      reason: `Stage is not waiting for input (status=${stageSnap.status})`,
      status: 409,
    };
  }

  let insertedForResume = false;
  let releaseDeferred = false;
  if (!isLive) {
    const wasActive = ports.isRunActive(runId);
    const tracked = await ports.ensureResumeTracked(runId);
    if (!tracked.ok) {
      ports.guard.release(resumeKey);
      return {
        ok: false,
        reason: tracked.reason,
        status: 409,
      };
    }
    insertedForResume = !wasActive;
  }

  try {
    const prefix = await ports.hitl.deliverAnswerPrefix(
      owner,
      runId,
      stageId,
      opaqueAnswer,
    );
    if (!prefix.ok) {
      if (insertedForResume) {
        ports.removeInsertedResume(runId);
      }
      return prefix;
    }
    ports.notifyGateClosed(runId, stageId);
    if (prefix.mode === "live" && ports.executionMode !== "process") {
      if (insertedForResume) {
        ports.removeInsertedResume(runId);
      }
      return { ok: true };
    }

    const inWorker = ports.runsInWorker
      ? await ports.runsInWorker()
      : ports.executionMode === "process";
    const done = inWorker
      ? ports.resumeViaSubprocess()
      : ports.reconstructAndContinue();
    ports.registerResumeUntrack(runId, done);
    const ackMs = ports.resumeAckMs ?? RESUME_ACK_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = Symbol("pending");
    const raced = await Promise.race([
      done,
      new Promise<typeof pending>((resolve) => {
        timer = setTimeout(() => resolve(pending), ackMs);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (raced === pending) {
      const log = ports.logger ?? rootLogger;
      const logLateFailure = (reason: string) =>
        log.warn("hitl.resume_failed_after_ack", "resume failed after answer was acknowledged", {
          run_id: runId,
          stage_id: stageId,
          reason,
        });
      void done.then(
        (outcome) => {
          if (!outcome.ok) logLateFailure(outcome.reason ?? "resume failed");
        },
        (error: unknown) =>
          logLateFailure(error instanceof Error ? error.message : String(error)),
      );
      if (!isLive) {
        releaseDeferred = true;
        const release = () => ports.guard.release(resumeKey);
        void done.then(release, release);
      }
      return { ok: true };
    }
    const outcome = raced;
    if (!outcome.ok) {
      return {
        ok: false,
        reason: outcome.reason ?? "resume failed",
        status: 500,
      };
    }
    return outcome.verification !== undefined
      ? { ok: true, verification: outcome.verification }
      : { ok: true };
  } finally {
    if (!isLive && !releaseDeferred) {
      ports.guard.release(resumeKey);
    }
  }
}
