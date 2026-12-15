import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Effect, Fiber } from "effect";
import type { StageLogLine } from "../agent/activity.js";
import { STAGE_TIMEOUT_REASON_PREFIX } from "../agent/stageTimeout.js";
import { logger as rootLogger } from "../logging/logger.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import { STAGE_ABANDONED_REASON, type AttemptCarry, type EnginePipeline } from "../engine/decide.js";
import { answerGate } from "../engine/gates.js";
import {
  abandonStage,
  decideFeedbackLoop,
  decideRecovery,
  resumeStage,
  retryStage,
} from "../engine/operatorActions.js";
import {
  runEngine,
  type AttemptOutcome,
  type StageExecutorPort,
} from "../engine/engineLoop.js";
import { EngineError } from "../engine/errors.js";
import { createMemoryRunEventStore, type MemoryRunEventStore } from "../engine/memoryRunEventStore.js";
import type { StoredRunEvent } from "../engine/events.js";
import {
  compareRuns,
  feedbackSessionModes,
  gateCounts,
  happensBefore,
  normaliseEngineEvents,
  type Difference,
  type NormalisedRun,
} from "../engine/shadow/compare.js";
import { knownMatchers, type CurrentStageEvent } from "../engine/shadow/knownDifferences.js";
import { unsupportedEngineFeatures } from "../engine/support.js";
import type { RunStore, RunStatus, StageExecutionPatch } from "../runstore/port.js";
import { attemptWorkspaceDir } from "../runstore/workspaceLayout.js";
import { COMPLETION_VERIFICATION_FAILURE_PREFIX } from "../types/completion.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { StageGateKind } from "../types/stage.js";
import { COMPLETION_CANDIDATE_ENVELOPE_FILENAME } from "./verifiedStageExecution.js";
import { sleepWithSignal } from "../effect/time.js";

export const ENGINE_SHADOW_ENV = "STAGEFLOW_ENGINE_SHADOW";
export const ENGINE_SHADOW_REPORT = "engine-shadow.json";

const log = rootLogger.child({ component: "engine.shadow" });

export type ShadowOutcome = "agree" | "known" | "disagree" | "incomplete" | "skipped" | "error";

export type ShadowReport = {
  run_id: string;
  pipeline_id: string;
  outcome: ShadowOutcome;
  fields: string[];
  matchers?: string[];
  diffs?: Difference[];
  code?: string;
  feature?: string;
};

type Distort = (stageId: string, attempt: number, outcome: AttemptOutcome) => AttemptOutcome;

type ShadowAction =
  | { type: "retry"; stageId: string }
  | { type: "resume"; stageId: string }
  | { type: "answer"; gateId: string; answer: unknown }
  | { type: "feedback"; stageId: string; decision: "extend" | "continue" | "abandon"; reason?: string }
  | { type: "recover"; stageId: string; action: "retry" | "stop"; guidance?: string }
  | { type: "cancel" };

type Slot = {
  outcomes: AttemptOutcome[];
  waiters: Array<(outcome: AttemptOutcome) => void>;
  envelope?: StageEnvelope;
  succeeded: boolean;
  pushedSuccess: boolean;
  verification?: string;
  prompts: Array<{ gateId: string; kind: StageGateKind; prompt: unknown }>;
  route?: { status: "selected"; nextStageIds: string[] } | { status: "error"; code?: string; message?: string };
  routeWaiters: Array<(route: NonNullable<Slot["route"]>) => void>;
};

export type ShadowFollow = {
  currentFinished(reason?: string): void;
  done: Promise<ShadowReport | undefined>;
};

const shadowSessions = new Map<string, Session>();
const shadowWrappers = new WeakMap<object, RunStore>();
const shadowHooks: { distort?: Distort } = { distort: undefined };

function notifyAfter<T>(pending: Promise<T>, note: () => void): Promise<T> {
  pending.then(
    () => {
      try {
        note();
      } catch {
        // The shadow never changes the real write.
      }
    },
    () => undefined,
  );
  return pending;
}

export function engineShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[ENGINE_SHADOW_ENV];
  return raw === "1" || raw === "true";
}

export function observeRunStore(store: RunStore): RunStore {
  const cached = shadowWrappers.get(store);
  if (cached !== undefined) return cached;
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "appendStageEvent") {
        return (
          owner: OwnerScope,
          runId: string,
          stageId: string,
          event: StageLogLine,
          options?: { attempt?: number },
        ) =>
          notifyAfter(target.appendStageEvent(owner, runId, stageId, event, options), () => {
            noteStageEvent(runId, stageId, event, options?.attempt);
          });
      }
      if (prop === "writeEnvelope") {
        return (
          owner: OwnerScope,
          runId: string,
          stageId: string,
          envelope: StageEnvelope,
          options?: { attempt?: number },
        ) =>
          notifyAfter(target.writeEnvelope(owner, runId, stageId, envelope, options), () => {
            noteEnvelope(runId, stageId, envelope, options?.attempt);
          });
      }
      if (prop === "updateStageExecution") {
        return (owner: OwnerScope, runId: string, stageId: string, attempt: number, patch: StageExecutionPatch) =>
          notifyAfter(target.updateStageExecution(owner, runId, stageId, attempt, patch), () => {
            noteExecution(runId, stageId, attempt, patch);
          });
      }
      if (prop === "updateRunStatus") {
        return (owner: OwnerScope, runId: string, status: RunStatus) =>
          notifyAfter(target.updateRunStatus(owner, runId, status), () => {
            if (status === "cancelled") noteAction(runId, { type: "cancel" });
          });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  shadowWrappers.set(store, wrapped);
  shadowWrappers.set(wrapped, wrapped);
  return wrapped;
}

export function noteEngineShadowAction(runId: string, action: ShadowAction): void {
  noteAction(runId, action);
}

export function finishEngineShadow(runId: string, reason?: string): void {
  shadowSessions.get(runId)?.finishCurrent(reason);
}

export function dropEngineShadowAction(
  runId: string,
  type: ShadowAction["type"],
  stageId?: string,
): void {
  shadowSessions.get(runId)?.dropQueued(type, stageId);
}

export function beginEngineShadow(input: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  workspaceDir: string;
  maxActiveStages: number;
  skipGates?: boolean;
}): ShadowFollow {
  if (!engineShadowEnabled()) {
    return { currentFinished() {}, done: Promise.resolve(undefined) };
  }
  const existing = shadowSessions.get(input.runId);
  if (existing !== undefined) return existing.follow;
  const session = new Session(input);
  shadowSessions.set(input.runId, session);
  session.start();
  return session.follow;
}

export function engineShadowDone(runId: string): Promise<ShadowReport | undefined> {
  return shadowSessions.get(runId)?.follow.done ?? Promise.resolve(undefined);
}

export async function engineShadowEvents(runId: string): Promise<StoredRunEvent[] | undefined> {
  const session = shadowSessions.get(runId);
  if (session === undefined) return undefined;
  return session.events.read(session.owner, runId);
}

export function noteEngineShadowResume(workspaceDir: string, runId: string, pipelineId: string): void {
  if (!engineShadowEnabled()) return;
  if (shadowSessions.has(runId)) return;
  const file = reportPath(workspaceDir);
  void readFile(file, "utf8")
    .then(async (text) => {
      const parsed = JSON.parse(text) as { outcome?: string };
      if (parsed.outcome !== "running") return;
      await writeReport(workspaceDir, {
        run_id: runId,
        pipeline_id: pipelineId,
        outcome: "incomplete",
        fields: [],
      });
    })
    .catch(() => undefined);
}

export function interruptEngineShadows(): void {
  for (const session of shadowSessions.values()) session.stopAsRestart();
}

export function setEngineShadowDistortForTests(distort: Distort | undefined): void {
  shadowHooks.distort = distort;
}

export async function restartEngineShadowForTests(): Promise<void> {
  const sessions = [...shadowSessions.values()];
  for (const session of sessions) session.stopAsRestart();
  await Promise.all(sessions.map((session) => session.follow.done));
}

export async function readEngineShadowReport(workspaceDir: string): Promise<ShadowReport | undefined> {
  try {
    return JSON.parse(await readFile(reportPath(workspaceDir), "utf8")) as ShadowReport;
  } catch {
    return undefined;
  }
}

export function resetEngineShadowForTests(): void {
  for (const session of shadowSessions.values()) session.stopAsRestart();
  shadowSessions.clear();
  shadowHooks.distort = undefined;
}

function noteStageEvent(runId: string, stageId: string, event: StageLogLine, attempt: number | undefined): void {
  try {
    shadowSessions.get(runId)?.onStageEvent(stageId, event, attempt);
  } catch {
    // The shadow never changes the real write.
  }
}

function noteEnvelope(runId: string, stageId: string, envelope: StageEnvelope, attempt: number | undefined): void {
  try {
    shadowSessions.get(runId)?.onEnvelope(stageId, envelope, attempt);
  } catch {
    // The shadow never changes the real write.
  }
}

function noteExecution(runId: string, stageId: string, attempt: number, patch: StageExecutionPatch): void {
  try {
    shadowSessions.get(runId)?.onExecution(stageId, attempt, patch);
  } catch {
    // The shadow never changes the real write.
  }
}

function noteAction(runId: string, action: ShadowAction): void {
  try {
    shadowSessions.get(runId)?.enqueue(action);
  } catch {
    // The shadow never changes the real write.
  }
}

function reportPath(workspaceDir: string): string {
  return path.join(workspaceDir, ENGINE_SHADOW_REPORT);
}

function hashPayload(value: unknown): string {
  const text = JSON.stringify(value) ?? "null";
  return createHash("sha256").update(text).digest("hex");
}

function hashedDiff(diff: Difference): Difference {
  if (!diff.field.endsWith(".envelope")) return diff;
  return { field: diff.field, current: hashPayload(diff.current), next: hashPayload(diff.next) };
}

async function writeReport(workspaceDir: string, report: ShadowReport): Promise<void> {
  await writeFile(reportPath(workspaceDir), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log.info("run_shadow", "engine shadow finished", {
    run_id: report.run_id,
    pipeline_id: report.pipeline_id,
    outcome: report.outcome,
    fields: report.fields,
    ...(report.matchers !== undefined ? { matchers: report.matchers } : {}),
    ...(report.diffs !== undefined ? { diffs: report.diffs } : {}),
    ...(report.code !== undefined ? { code: report.code } : {}),
    ...(report.feature !== undefined ? { feature: report.feature } : {}),
  });
}

class Session {
  readonly events: MemoryRunEventStore;
  owner: OwnerScope;
  readonly follow: ShadowFollow;
  private readonly slots = new Map<string, Slot>();
  private readonly asked = new Set<string>();
  private readonly started = new Set<string>();
  private readonly currentEvents: CurrentStageEvent[] = [];
  private readonly sessionModes: Record<string, Array<string | undefined>> = {};
  private readonly actions: ShadowAction[] = [];
  private readonly wakeups: Array<() => void> = [];
  private readonly abort = new AbortController();
  private resolvedDone = false;
  private currentDone = false;
  private finishSeq = 0;
  private appliedAtFinish = 0;
  private yieldedForOperator = false;
  private restarted = false;
  private haltReason: string | undefined;
  private pipelineId = "";
  private ownerResolved = false;
  private resolveDone: (report: ShadowReport | undefined) => void = () => undefined;

  constructor(
    private readonly input: {
      store: RunStore;
      owner: OwnerScope;
      runId: string;
      workspaceDir: string;
      maxActiveStages: number;
      skipGates?: boolean;
    },
  ) {
    this.events = createMemoryRunEventStore();
    this.owner = ownerScope("shadow-pending");
    this.follow = {
      currentFinished: (reason) => this.finishCurrent(reason),
      done: new Promise((resolve) => {
        this.resolveDone = resolve;
      }),
    };
  }

  start(): void {
    const session = this;
    this.fiber = Effect.runFork(
      Effect.promise(() => session.drive(session.abort.signal)).pipe(
        Effect.ensuring(Effect.sync(() => session.abort.abort())),
      ),
    );
  }

  private fiber: ReturnType<typeof Effect.runFork> | undefined;

  stopAsRestart(): void {
    this.restarted = true;
    this.abort.abort();
    if (this.fiber !== undefined) void Effect.runPromise(Fiber.interrupt(this.fiber));
    this.wake();
  }

  enqueue(action: ShadowAction): void {
    this.actions.push(action);
    this.wake();
  }

  dropQueued(type: ShadowAction["type"], stageId?: string): void {
    for (let index = this.actions.length - 1; index >= 0; index -= 1) {
      const action = this.actions[index];
      if (action === undefined || action.type !== type) continue;
      if (stageId !== undefined && "stageId" in action && action.stageId !== stageId) continue;
      this.actions.splice(index, 1);
    }
  }

  onStageEvent(stageId: string, event: StageLogLine, attempt: number | undefined): void {
    this.currentEvents.push({ stageId, ...(attempt !== undefined ? { attempt } : {}), event });
    const slotAttempt = attempt ?? 1;
    if (event.event === "started") this.started.add(keyOf(stageId, slotAttempt));
    if (event.event === "operator_prompt") {
      this.slot(stageId, slotAttempt).prompts.push({
        gateId: event.prompt.id,
        kind: event.prompt.kind,
        prompt: event.prompt,
      });
    }
    if (event.event === "operator_answer") {
      this.enqueue({ type: "answer", gateId: event.promptId, answer: event.answer });
    }
    if (event.event === "resumed") this.enqueue({ type: "resume", stageId });
    if (event.event === "feedback_loop_decided") {
      this.enqueue({
        type: "feedback",
        stageId,
        decision: event.decision,
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      });
    }
    if (event.event === "manual_recovery_requested") {
      this.enqueue({
        type: "recover",
        stageId,
        action: "retry",
        ...(event.guidance !== undefined ? { guidance: event.guidance } : {}),
      });
    }
    if (event.event === "manual_recovery_stopped") {
      this.enqueue({ type: "recover", stageId, action: "stop" });
    }
    if (event.event === "waiting_for_input") {
      const slot = this.slot(stageId, slotAttempt);
      if (slot.prompts.length > 0) this.pushOutcome(slot, { status: "waiting", gates: slot.prompts.splice(0) });
    }
    if (event.event === "succeeded") {
      const slot = this.slot(stageId, slotAttempt);
      slot.succeeded = true;
      this.flushSuccess(slot);
    }
    if (event.event === "failed") {
      void this.pushFailure(stageId, slotAttempt, event.reason).catch((error: unknown) => {
        this.engineError = error;
        this.wake();
      });
    }
    this.wake();
  }

  onEnvelope(stageId: string, envelope: StageEnvelope, attempt: number | undefined): void {
    const slot = this.slot(stageId, attempt ?? 1);
    slot.envelope = envelope;
    this.flushSuccess(slot);
    this.wake();
  }

  onExecution(stageId: string, attempt: number, patch: StageExecutionPatch): void {
    const slot = this.slot(stageId, attempt);
    if (patch.verification_outcome !== undefined) slot.verification = patch.verification_outcome;
    if (patch.function_route !== undefined && patch.function_route !== null) {
      const route = patch.function_route;
      const resolved =
        route.status === "selected"
          ? { status: "selected" as const, nextStageIds: [...route.nextStageIds] }
          : { status: "error" as const, ...(route.code !== undefined ? { code: route.code } : {}), ...(route.message !== undefined ? { message: route.message } : {}) };
      slot.route = resolved;
      const waiter = slot.routeWaiters.shift();
      if (waiter !== undefined) waiter(resolved);
    }
    this.wake();
  }

  engineError: unknown;

  blockedWithoutOutcome(): boolean {
    for (const slot of this.slots.values()) {
      if (slot.waiters.length > 0 && slot.outcomes.length === 0) return true;
    }
    return false;
  }

  finishCurrent(reason: string | undefined): void {
    this.finishSeq += 1;
    this.currentDone = true;
    this.yieldedForOperator = false;
    if (reason !== undefined) this.haltReason = reason;
    this.wake();
  }

  private async drive(signal: AbortSignal): Promise<void> {
    try {
      const meta = await this.input.store.readRunMeta(this.input.owner, this.input.runId);
      this.pipelineId = meta.pipeline_id;
      const dag = meta.pipeline_dag;
      if (dag === undefined) {
        await this.publish({ outcome: "error", code: "SHADOW_NO_DAG" });
        return;
      }
      const pipeline: EnginePipeline = { dag };
      const unsupported = unsupportedEngineFeatures(pipeline);
      if (unsupported.length > 0) {
        await this.publish({ outcome: "skipped", feature: unsupported.join(",") });
        return;
      }
      this.owner = this.input.owner;
      this.ownerResolved = true;
      this.events.registerRun(this.owner, this.input.runId);
      await this.rewriteRunningMarker();
      let engineDone = false;
      let status: string | undefined;
      const launch = (): void => {
        engineDone = false;
        void runEngine({
          owner: this.owner,
          runId: this.input.runId,
          pipeline,
          pipelineId: this.pipelineId,
          revision: meta.catalog_revision ?? null,
          store: this.events,
          executor: this.executor(),
          routes: this.routes(),
          clock: () => new Date().toISOString(),
          maxActiveStages: this.input.maxActiveStages,
          signal,
          skipGates: this.input.skipGates === true,
        }).then(
          (result) => {
            status = result.status;
            engineDone = true;
            this.wake();
          },
          (error: unknown) => {
            this.engineError = error;
            engineDone = true;
            this.wake();
          },
        );
      };
      launch();
      const publishSettled = async (): Promise<void> => {
        const seen = await this.events.read(this.owner, this.input.runId);
        await this.publishComparison(pipeline, seen, status);
        this.currentDone = false;
        this.yieldedForOperator = false;
        this.appliedAtFinish = this.finishSeq;
      };
      while (!signal.aborted && engineShadowEnabled()) {
        if (this.engineError !== undefined) throw this.engineError;
        if (engineDone) {
          const gen = this.finishSeq;
          const applied = await this.flushActions();
          if (applied) {
            if (this.finishSeq === gen) this.currentDone = false;
            this.appliedAtFinish = this.finishSeq;
            this.yieldedForOperator = false;
            launch();
            continue;
          }
          if (this.currentDone && this.finishSeq > this.appliedAtFinish) {
            if (!this.yieldedForOperator) {
              this.yieldedForOperator = true;
              await sleepWithSignal(0, signal);
              continue;
            }
            await publishSettled();
            continue;
          }
        } else if (
          this.currentDone &&
          this.blockedWithoutOutcome() &&
          this.finishSeq > this.appliedAtFinish
        ) {
          if (!this.yieldedForOperator) {
            this.yieldedForOperator = true;
            await sleepWithSignal(0, signal);
            continue;
          }
          await publishSettled();
          continue;
        }
        await this.waitWake(signal);
      }
      if (!this.resolvedDone) {
        await this.publish({ outcome: "incomplete" });
      }
      return;
    } catch (error) {
      if (this.resolvedDone) return;
      if (signal.aborted || this.restarted) {
        await this.publish({ outcome: "incomplete" });
        return;
      }
      const code = error instanceof EngineError ? error.code : "SHADOW_ERROR";
      await this.publish({ outcome: "error", code });
    }
  }

  private async rewriteRunningMarker(): Promise<void> {
    await writeFile(
      reportPath(this.input.workspaceDir),
      `${JSON.stringify({ run_id: this.input.runId, pipeline_id: this.pipelineId, outcome: "running", fields: [] }, null, 2)}\n`,
      "utf8",
    );
  }

  private async flushActions(): Promise<boolean> {
    if (!this.ownerResolved) return false;
    let applied = false;
    const pending: ShadowAction[] = [];
    const batch = this.actions.splice(0);
    for (const action of batch) {
      try {
        await this.apply(action);
        applied = true;
      } catch {
        pending.push(action);
      }
    }
    this.actions.unshift(...pending);
    return applied;
  }

  private async apply(action: ShadowAction): Promise<void> {
    const at = new Date().toISOString();
    const base = { store: this.events, owner: this.owner, runId: this.input.runId, at };
    if (action.type === "retry") {
      await retryStage({ ...base, stageInstanceId: action.stageId });
      return;
    }
    if (action.type === "resume") {
      await resumeStage({ ...base, stageInstanceId: action.stageId });
      return;
    }
    if (action.type === "answer") {
      await answerGate({ ...base, gateId: action.gateId, answer: action.answer });
      return;
    }
    if (action.type === "feedback") {
      await decideFeedbackLoop({
        ...base,
        sourceStageId: action.stageId,
        decision: action.decision,
        ...(action.reason !== undefined ? { reason: action.reason } : {}),
      });
      return;
    }
    if (action.type === "recover") {
      await decideRecovery({
        ...base,
        stageInstanceId: action.stageId,
        action: action.action,
        ...(action.guidance !== undefined ? { guidance: action.guidance } : {}),
      });
      return;
    }
    const last = await this.events.lastSeq(this.owner, this.input.runId);
    await this.events.append(this.owner, this.input.runId, last, [{ at, event: { type: "RunCancelled" } }]);
  }

  private executor(): StageExecutorPort {
    return {
      runAttempt: async ({ stageInstanceId, attempt, carry }) => {
        this.noteAsked(stageInstanceId, attempt, carry);
        const outcome = await this.takeOutcome(stageInstanceId, attempt);
        if (outcome.status === "failed" && outcome.reason === STAGE_ABANDONED_REASON) {
          await abandonStage({
            store: this.events,
            owner: this.owner,
            runId: this.input.runId,
            stageInstanceId,
            at: new Date().toISOString(),
          }).catch(() => undefined);
        }
        return this.distort(stageInstanceId, attempt, outcome);
      },
      resumeAttempt: async ({ stageInstanceId, attempt }) => {
        this.noteAsked(stageInstanceId, attempt);
        const outcome = await this.takeOutcome(stageInstanceId, attempt);
        return this.distort(stageInstanceId, attempt, outcome);
      },
    };
  }

  private routes() {
    return {
      select: async (input: { stageInstanceId: string; attempt: number }) => {
        const route = await this.takeRoute(input.stageInstanceId, input.attempt);
        return route;
      },
    };
  }

  private noteAsked(stageId: string, attempt: number, carry?: AttemptCarry): void {
    this.asked.add(keyOf(stageId, attempt));
    (this.sessionModes[stageId] ??= []).push(carry?.sessionMode);
  }

  private distort(stageId: string, attempt: number, outcome: AttemptOutcome): AttemptOutcome {
    return shadowHooks.distort !== undefined ? shadowHooks.distort(stageId, attempt, outcome) : outcome;
  }

  private async takeOutcome(stageId: string, attempt: number): Promise<AttemptOutcome> {
    const slot = this.slot(stageId, attempt);
    const queued = slot.outcomes.shift();
    if (queued !== undefined) return queued;
    return new Promise((resolve, reject) => {
      const waiter = (outcome: AttemptOutcome) => resolve(outcome);
      slot.waiters.push(waiter);
      const onAbort = () => {
        const index = slot.waiters.indexOf(waiter);
        if (index >= 0) slot.waiters.splice(index, 1);
        reject(Object.assign(new Error("aborted"), { code: "aborted" }));
      };
      if (this.abort.signal.aborted) onAbort();
      else this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async takeRoute(stageId: string, attempt: number): Promise<NonNullable<Slot["route"]>> {
    const slot = this.slot(stageId, attempt);
    if (slot.route !== undefined) return slot.route;
    return new Promise((resolve, reject) => {
      slot.routeWaiters.push(resolve);
      const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "aborted" }));
      if (this.abort.signal.aborted) onAbort();
      else this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async pushFailure(stageId: string, attempt: number, reason: string): Promise<void> {
    const slot = this.slot(stageId, attempt);
    if (reason.startsWith(STAGE_TIMEOUT_REASON_PREFIX) || reason === STAGE_ABANDONED_REASON) {
      this.pushOutcome(slot, { status: "failed", reason });
      return;
    }
    const verify =
      reason.startsWith(COMPLETION_VERIFICATION_FAILURE_PREFIX) || slot.verification === "failed";
    if (!verify) {
      this.pushOutcome(slot, { status: "failed", reason });
      return;
    }
    let envelope: StageEnvelope | undefined = slot.envelope;
    try {
      const file = path.join(
        attemptWorkspaceDir(this.input.workspaceDir, stageId, attempt),
        COMPLETION_CANDIDATE_ENVELOPE_FILENAME,
      );
      envelope = JSON.parse(await readFile(file, "utf8")) as StageEnvelope;
    } catch {
      envelope = slot.envelope;
    }
    if (envelope === undefined) {
      this.pushOutcome(slot, { status: "failed", reason });
      return;
    }
    const checks = await this.input.store.listVerificationCheckResults(this.input.owner, this.input.runId, stageId, attempt).catch(
      () => [],
    );
    const failedChecks = checks.filter((check) => check.status === "failed");
    this.pushOutcome(slot, {
      status: "verify_failed",
      envelope,
      reason,
      ...(failedChecks.length > 0 ? { failedChecks } : {}),
    });
  }

  private flushSuccess(slot: Slot): void {
    if (!slot.succeeded || slot.pushedSuccess || slot.envelope === undefined) return;
    slot.pushedSuccess = true;
    this.pushOutcome(slot, { status: "succeeded", envelope: slot.envelope });
  }

  private pushOutcome(slot: Slot, outcome: AttemptOutcome): void {
    const waiter = slot.waiters.shift();
    if (waiter !== undefined) waiter(outcome);
    else slot.outcomes.push(outcome);
  }

  private slot(stageId: string, attempt: number): Slot {
    const key = keyOf(stageId, attempt);
    const existing = this.slots.get(key);
    if (existing !== undefined) return existing;
    const created: Slot = {
      outcomes: [],
      waiters: [],
      succeeded: false,
      pushedSuccess: false,
      prompts: [],
      routeWaiters: [],
    };
    this.slots.set(key, created);
    return created;
  }

  private async publishComparison(
    pipeline: EnginePipeline,
    seen: readonly StoredRunEvent[],
    status: string | undefined,
  ): Promise<void> {
    const current = await normaliseCurrent(this.input.store, this.input.owner, this.input.runId, pipeline, this.haltReason);
    const next = normaliseEngineEvents({
      pipeline,
      events: seen,
      status,
      sessionModes: this.sessionModes,
    });
    const diffs = compareRuns(current, next);
    const onlyNext = [...this.asked].filter((key) => !this.started.has(key)).sort();
    const onlyCurrent = [...this.started].filter((key) => !this.asked.has(key)).sort();
    if (onlyNext.length > 0) diffs.push({ field: "scheduled.onlyNext", current: [], next: onlyNext });
    if (onlyCurrent.length > 0) diffs.push({ field: "scheduled.onlyCurrent", current: onlyCurrent, next: [] });
    const hashed = diffs.map(hashedDiff);
    const matchers = knownMatchers({
      currentEvents: this.currentEvents,
      nextEvents: seen,
      diffs: hashed,
    });
    if (diffs.length === 0) {
      await this.publish({ outcome: "agree", fields: [], diffs: [] });
      return;
    }
    if (matchers !== undefined) {
      await this.publish({ outcome: "known", fields: hashed.map((diff) => diff.field), matchers, diffs: hashed });
      return;
    }
    await this.publish({ outcome: "disagree", fields: hashed.map((diff) => diff.field), diffs: hashed });
  }

  private async publish(partial: Omit<ShadowReport, "run_id" | "pipeline_id" | "fields"> & { fields?: string[] }): Promise<void> {
    const report: ShadowReport = {
      run_id: this.input.runId,
      pipeline_id: this.pipelineId,
      fields: partial.fields ?? [],
      ...partial,
    };
    try {
      await writeReport(this.input.workspaceDir, report);
    } catch {
      log.info("run_shadow", "engine shadow finished", {
        run_id: report.run_id,
        pipeline_id: report.pipeline_id,
        outcome: "error",
        fields: [],
        code: "SHADOW_REPORT_WRITE",
      });
    }
    if (!this.resolvedDone) {
      this.resolvedDone = true;
      this.resolveDone(report);
    }
    shadowSessions.set(this.input.runId, this);
  }

  private waitWake(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(Object.assign(new Error("aborted"), { code: "aborted" }));
    return new Promise((resolve, reject) => {
      const finish = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = this.wakeups.indexOf(finish);
        if (index >= 0) this.wakeups.splice(index, 1);
        reject(Object.assign(new Error("aborted"), { code: "aborted" }));
      };
      this.wakeups.push(finish);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private wake(): void {
    const pending = this.wakeups.splice(0);
    for (const wakeup of pending) wakeup();
  }
}

function keyOf(stageId: string, attempt: number): string {
  return `${stageId}#${attempt}`;
}

function haltReasonOf(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return /route if field missing from payload$|^routing failed for stage /.test(reason) ? reason : undefined;
}

async function normaliseCurrent(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  pipeline: EnginePipeline,
  runReason: string | undefined,
): Promise<NormalisedRun> {
  const detail = await store.readRun(owner, runId);
  const meta = await store.readRunMeta(owner, runId);
  const finalDag = meta.pipeline_dag ?? pipeline.dag;
  const stages: NormalisedRun["stages"] = {};
  const finishedAt = new Map<string, number>();
  const startedAt = new Map<string, number>();
  const modes: Record<string, Array<string | undefined>> = {};
  const kinds: Record<string, string[]> = {};
  for (const node of finalDag.nodes) {
    const snapshot = detail.stages.find((stage) => stage.stage_id === node.id);
    const executions = await store.listStageExecutions(owner, runId, node.id);
    const final =
      snapshot?.status === "succeeded" || snapshot?.status === "failed" || snapshot?.status === "skipped"
        ? snapshot.status
        : "not_started";
    const last = executions[executions.length - 1];
    stages[node.id] = {
      final,
      attempts: executions.length,
      ...(final === "succeeded" && snapshot?.envelope ? { envelope: snapshot.envelope } : {}),
    };
    const started = executions[0]?.started_at;
    const finished = last?.finished_at;
    if (started !== undefined) {
      const parsed = Date.parse(started);
      if (Number.isFinite(parsed)) startedAt.set(node.id, parsed);
    }
    if (finished !== undefined) {
      const parsed = Date.parse(finished);
      if (Number.isFinite(parsed)) finishedAt.set(node.id, parsed);
    }
    const events = await store.listStageEvents(owner, runId, node.id);
    for (const event of events) {
      if (event.event === "operator_prompt") (kinds[node.id] ??= []).push(event.prompt.kind);
    }
    if (executions.length > 0) {
      const list = (modes[node.id] ??= []);
      while (list.length < executions.length) list.push(undefined);
    }
  }
  for (const loop of await store.listFeedbackLoops(owner, runId)) {
    for (const replay of await store.listFeedbackReplays(owner, runId, loop.loop_id)) {
      for (const pass of await store.listFeedbackReplayStagePasses(owner, runId, replay.replay_id)) {
        const list = (modes[pass.stage_id] ??= []);
        while (list.length < pass.stage_attempt) list.push(undefined);
        list[pass.stage_attempt - 1] = pass.session_mode === "resume" ? "feedback_resume" : "new_session";
      }
    }
  }
  const parked = detail.waiting_kind === "feedback_loop_decision";
  const status = parked
    ? "waiting"
    : detail.status === "succeeded" || detail.status === "cancelled"
      ? detail.status
      : "failed";
  const sessionModes = feedbackSessionModes(modes);
  const replays: Record<string, number> = {};
  for (const loop of await store.listFeedbackLoops(owner, runId)) {
    const count = (await store.listFeedbackReplays(owner, runId, loop.loop_id)).length;
    if (count > 0) replays[loop.source_stage_id] = count;
  }
  const haltReason = haltReasonOf(runReason);
  return {
    status,
    stages,
    happensBefore: happensBefore(finalDag, finishedAt, startedAt),
    gates: gateCounts(kinds),
    ...(haltReason !== undefined ? { haltReason } : {}),
    ...(Object.keys(sessionModes).length > 0 ? { sessionModes } : {}),
    ...(Object.keys(replays).length > 0 ? { replays } : {}),
  };
}
