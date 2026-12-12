import { SKIP_GATES_WAIT_REASON } from "../hitl/waitSupport.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { StageEnvelope } from "../types/envelope.js";
import {
  carryOf,
  decide,
  effectiveDag,
  foldRunState,
  type AttemptCarry,
  type EnginePipeline,
  type GateAnswer,
  type GateRef,
} from "./decide.js";
import { eligibleRouteChildren, routingFailureText, type FunctionRouteChild } from "../runtime/functionRouteSelection.js";
import { engineAwait } from "./engineAwait.js";
import { EngineError } from "./errors.js";
import { RunEventStoreError, type RunEventStore } from "./eventStore.js";
import type { NewRunEvent, RunEvent, StoredRunEvent } from "./events.js";
import { unsupportedEngineFeatures } from "./support.js";

/** Abort reason that drops an in-memory loop without writing a cancel event. */
export const NEXT_ENGINE_PROCESS_DROP = "stageflow-next-engine-drop";

export type OpenedGate = GateRef;

export type AttemptOutcome =
  | { status: "succeeded"; envelope: StageEnvelope }
  | { status: "failed"; reason: string; code?: string }
  | { status: "verify_failed"; envelope: StageEnvelope; reason: string; failedChecks?: unknown }
  | { status: "waiting"; gates: OpenedGate[] };

export interface StageExecutorPort {
  /**
   * Runs one attempt. After a restart the loop calls it again for an attempt
   * that was started but never recorded an outcome, so it must tolerate a
   * repeat of the same (runId, stageInstanceId, attempt).
   */
  runAttempt(input: {
    runId: string;
    stageInstanceId: string;
    attempt: number;
    signal: AbortSignal;
    carry?: AttemptCarry;
  }): Promise<AttemptOutcome>;
  /**
   * Continues an attempt. `answers` delivers operator answers. `continue`
   * resumes a timed-out attempt on the same session and passes no answers.
   * Must tolerate a repeat of the same input after a crash.
   */
  resumeAttempt(input: {
    runId: string;
    stageInstanceId: string;
    attempt: number;
    mode: "answers" | "continue";
    answers: GateAnswer[];
    signal: AbortSignal;
  }): Promise<AttemptOutcome>;
}

export type RouteSelection =
  | { status: "selected"; nextStageIds: string[] }
  | { status: "error"; code?: string; message?: string };

export interface RouteFunctionPort {
  /**
   * Asks the stage's routing function which children run. The answer must already
   * be judged (shape, unknown ids, counts). After a restart the loop calls it again
   * for a succeeded attempt that has no selection, so it must tolerate a repeat of
   * the same (runId, stageInstanceId, attempt).
   */
  select(input: {
    runId: string;
    stageInstanceId: string;
    attempt: number;
    envelope: StageEnvelope;
    children: FunctionRouteChild[];
    signal: AbortSignal;
  }): Promise<RouteSelection>;
}

/**
 * A run's workspace, bound to its current folder by the caller (see `bindWorkspaceSnapshots`).
 * Every call must tolerate a repeat of the same input after a crash. After `snapshot` the caller
 * does not use the workspace until `restore` returns.
 */
export interface WorkspaceSnapshotsPort {
  snapshot(owner: OwnerScope, input: { runId: string }): Promise<{ snapshotId: string }>;
  restore(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<unknown>;
  discard(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<void>;
}

/** The snapshot a waiting run released its workspace into and has not restored or finished with. */
function outstandingSnapshot(events: readonly StoredRunEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!.event;
    if (event.type === "WorkspaceSnapshotted") return event.snapshotId;
    if (event.type === "WorkspaceRestored" || event.type === "RunFinished") return undefined;
  }
  return undefined;
}

/** Every snapshot taken since the run last finished, oldest first and without repeats. */
function liveSnapshots(events: readonly StoredRunEvent[]): string[] {
  const ids = new Set<string>();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!.event;
    if (event.type === "RunFinished") break;
    if (event.type === "WorkspaceSnapshotted") ids.add(event.snapshotId);
  }
  return [...ids].reverse();
}

export type EngineRunInput = {
  owner: OwnerScope;
  runId: string;
  pipeline: EnginePipeline;
  pipelineId: string;
  revision: string | null;
  store: RunEventStore;
  executor: StageExecutorPort;
  /** Required when a stage has a routing function. */
  routes?: RouteFunctionPort;
  clock: () => string;
  maxActiveStages: number;
  signal: AbortSignal;
  /** A waiting outcome fails the attempt instead of opening gates. Default false. */
  skipGates?: boolean;
  /** Releases the workspace while the run waits. Without it the engine never touches the workspace. */
  snapshots?: WorkspaceSnapshotsPort;
};

function outcomeEvents(
  stageInstanceId: string,
  attempt: number,
  result: AttemptOutcome,
  skipGates: boolean,
): RunEvent[] {
  if (result.status === "succeeded") {
    return [{ type: "AttemptSucceeded", stageInstanceId, attempt, envelope: result.envelope }];
  }
  if (result.status === "failed") {
    return [
      {
        type: "AttemptFailed",
        stageInstanceId,
        attempt,
        reason: result.reason,
        ...(result.code !== undefined ? { code: result.code } : {}),
      },
    ];
  }
  if (result.status === "verify_failed") {
    return [
      {
        type: "VerifyFailed",
        stageInstanceId,
        attempt,
        reason: result.reason,
        ...(result.failedChecks !== undefined ? { failedChecks: result.failedChecks } : {}),
      },
    ];
  }
  if (skipGates) {
    return [{ type: "AttemptFailed", stageInstanceId, attempt, reason: SKIP_GATES_WAIT_REASON }];
  }
  return result.gates.map((gate) => ({
    type: "GateOpened" as const,
    stageInstanceId,
    attempt,
    gateId: gate.gateId,
    kind: gate.kind,
    ...(gate.prompt !== undefined ? { prompt: gate.prompt } : {}),
  }));
}

function isConflict(error: unknown): boolean {
  return error instanceof RunEventStoreError && error.code === "EVENT_SEQ_CONFLICT";
}

/**
 * Drives one run from its event log: read events, `decide`, apply commands.
 * A non-empty log is continued as is, which is how a run resumes; attempts
 * that started but never finished are run again.
 *
 * If the loop itself throws, running attempts are aborted and their outcomes are
 * not recorded, so a later `runEngine` re-runs them as it would after a crash.
 *
 * The caller must run at most one `runEngine` per run at a time.
 */
export async function runEngine(
  input: EngineRunInput,
): Promise<{ status: "succeeded" | "failed" | "cancelled" | "waiting" | "recovery_pending" }> {
  const { owner, runId, pipeline, store, executor, clock, signal } = input;
  const skipGates = input.skipGates === true;
  const unsupported = unsupportedEngineFeatures(pipeline);
  if (unsupported.length > 0) throw new EngineError("ENGINE_UNSUPPORTED_FEATURE", unsupported);
  const routes = input.routes;
  if (routes === undefined) {
    const routed = pipeline.dag.nodes.filter((node) => node.routeFunction !== undefined).map((node) => node.id);
    if (routed.length > 0) throw new EngineError("ENGINE_ROUTE_PORT_MISSING", routed);
  }
  if (!Number.isInteger(input.maxActiveStages) || input.maxActiveStages < 1) {
    throw new EngineError("ENGINE_INVALID_INPUT", ["maxActiveStages"]);
  }

  const attempts = new AbortController();
  const inFlight = new Map<string, Promise<void>>();
  let fatal: unknown;
  let abandoned = false;

  const snapshots = input.snapshots;

  const restoreSnapshot = async (events: readonly StoredRunEvent[]): Promise<boolean> => {
    const snapshotId = snapshots === undefined ? undefined : outstandingSnapshot(events);
    if (snapshots === undefined || snapshotId === undefined) return false;
    await engineAwait(() => snapshots.restore(owner, { runId, snapshotId }));
    await appendAtTail([{ type: "WorkspaceRestored", snapshotId }]);
    return true;
  };

  const releaseWorkspace = async (events: readonly StoredRunEvent[]): Promise<void> => {
    if (snapshots === undefined || outstandingSnapshot(events) !== undefined) return;
    const { snapshotId } = await engineAwait(() => snapshots.snapshot(owner, { runId }));
    await appendAtTail([{ type: "WorkspaceSnapshotted", snapshotId }]);
  };

  const stamp = (event: RunEvent): NewRunEvent => ({ at: clock(), event });

  const appendAtTail = async (events: RunEvent[]): Promise<void> => {
    for (;;) {
      const last = await engineAwait(() => store.lastSeq(owner, runId));
      try {
        await engineAwait(() => store.append(owner, runId, last, events.map(stamp)));
        return;
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    }
  };

  const settle = (
    stageInstanceId: string,
    attempt: number,
    run: () => Promise<AttemptOutcome>,
  ): void => {
    const key = `${stageInstanceId}#${attempt}`;
    if (inFlight.has(key)) return;
    const task = (async () => {
      let recorded: RunEvent[];
      try {
        recorded = outcomeEvents(stageInstanceId, attempt, await run(), skipGates);
      } catch {
        recorded = [
          {
            type: "AttemptFailed",
            stageInstanceId,
            attempt,
            reason: "stage executor threw",
            code: "EXECUTOR_ERROR",
          },
        ];
      }
      if (abandoned || recorded.length === 0) return;
      await appendAtTail(recorded);
    })()
      .catch((error) => {
        fatal ??= error;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, task);
  };

  const selectRoute = (
    routes: RouteFunctionPort,
    dag: EnginePipeline["dag"],
    stageInstanceId: string,
    attempt: number,
    envelope: StageEnvelope,
  ): void => {
    const key = `${stageInstanceId}#${attempt}#route`;
    if (inFlight.has(key)) return;
    const task = (async () => {
      let result: RouteSelection;
      try {
        result = await routes.select({
          runId,
          stageInstanceId,
          attempt,
          envelope,
          children: eligibleRouteChildren(dag, stageInstanceId, envelope.payload),
          signal: attempts.signal,
        });
      } catch (error) {
        result = {
          status: "error",
          code: "exception",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (abandoned || attempts.signal.aborted) return;
      await appendAtTail([
        result.status === "selected"
          ? { type: "FunctionRouteSelected", stageInstanceId, attempt, nextStageIds: result.nextStageIds }
          : {
              type: "SchedulingHalted",
              stageInstanceId,
              code: "FUNCTION_ROUTE_FAILED",
              reason: routingFailureText(stageInstanceId, result),
            },
      ]);
    })()
      .catch((error) => {
        fatal ??= error;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, task);
  };

  const launch = (stageInstanceId: string, attempt: number, carry?: AttemptCarry): void => {
    settle(stageInstanceId, attempt, () =>
      executor.runAttempt({
        runId,
        stageInstanceId,
        attempt,
        signal: attempts.signal,
        ...(carry !== undefined ? { carry } : {}),
      }),
    );
  };

  const resume = (
    stageInstanceId: string,
    attempt: number,
    mode: "answers" | "continue",
    answers: GateAnswer[],
  ): void => {
    settle(stageInstanceId, attempt, () =>
      executor.resumeAttempt({
        runId,
        stageInstanceId,
        attempt,
        mode,
        answers,
        signal: attempts.signal,
      }),
    );
  };

  let wake: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    wake = resolve;
  });
  if (signal.aborted) wake();
  else signal.addEventListener("abort", wake, { once: true });

  try {
    for (;;) {
      if (fatal !== undefined) throw fatal;
      const events: StoredRunEvent[] = await engineAwait(() => store.read(owner, runId));

      if (events.length === 0) {
        try {
          await engineAwait(() =>
            store.append(owner, runId, 0, [
            stamp({
              type: "RunStarted",
              pipelineId: input.pipelineId,
              revision: input.revision,
              dag: pipeline.dag,
            }),
            ]),
          );
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
        continue;
      }

      const folded = foldRunState(events);
      if (folded.finished !== undefined) return { status: folded.finished };

      if (signal.aborted && signal.reason === NEXT_ENGINE_PROCESS_DROP) {
        abandoned = true;
        return { status: "cancelled" };
      }
      if (signal.aborted && !folded.cancelled) {
        await appendAtTail([{ type: "RunCancelled" }]);
        attempts.abort();
        continue;
      }
      if (folded.cancelled) attempts.abort();

      const orphans = [...folded.instances].filter(
        ([id, inst]) =>
          (inst.state === "running" || inst.state === "scheduled") &&
          inst.resume === undefined &&
          !inFlight.has(`${id}#${inst.attempt}`),
      );
      if (orphans.length > 0) {
        if (!folded.cancelled && (await restoreSnapshot(events))) continue;
        if (folded.cancelled) {
          await appendAtTail(
            orphans.map(([id, inst]) => ({
              type: "AttemptFailed" as const,
              stageInstanceId: id,
              attempt: inst.attempt,
              reason: "run cancelled",
              code: "CANCELLED",
            })),
          );
        } else {
          for (const [id, inst] of orphans) launch(id, inst.attempt, carryOf(inst));
        }
        continue;
      }

      const commands = decide(pipeline, events);
      const finish = commands.find((c) => c.type === "FinishRun");
      if (finish?.type === "FinishRun") {
        if (inFlight.size > 0) {
          await Promise.race([...inFlight.values()]);
          continue;
        }
        if (snapshots !== undefined) {
          for (const snapshotId of liveSnapshots(events)) {
            await engineAwait(() => snapshots.discard(owner, { runId, snapshotId }));
          }
        }
        await appendAtTail([{ type: "RunFinished", status: finish.status }]);
        return { status: finish.status };
      }

      if (commands.some((c) => c.type === "ScheduleStage" || c.type === "ResumeAttempt") && (await restoreSnapshot(events))) {
        continue;
      }

      let slots = input.maxActiveStages - inFlight.size;
      const batch: RunEvent[] = [];
      const toLaunch: Array<[string, number, AttemptCarry | undefined]> = [];
      const toResume: Array<[string, number, "answers" | "continue", GateAnswer[]]> = [];
      const toSelect: Array<[string, number, StageEnvelope]> = [];
      for (const command of commands) {
        if (command.type === "SkipStage") {
          batch.push({
            type: "StageSkipped",
            stageInstanceId: command.stageInstanceId,
            reason: command.reason,
            ...(command.causeStageInstanceId !== undefined && {
              causeStageInstanceId: command.causeStageInstanceId,
            }),
          });
        } else if (command.type === "ScheduleStage" && slots > 0) {
          slots -= 1;
          batch.push(
            {
              type: "StageScheduled",
              stageInstanceId: command.stageInstanceId,
              attempt: command.attempt,
            },
            {
              type: "AttemptStarted",
              stageInstanceId: command.stageInstanceId,
              attempt: command.attempt,
            },
          );
          toLaunch.push([command.stageInstanceId, command.attempt, command.carry]);
        } else if (command.type === "ResumeAttempt") {
          toResume.push([command.stageInstanceId, command.attempt, command.mode, command.answers]);
        } else if (command.type === "SelectRoute") {
          const envelope = folded.instances.get(command.stageInstanceId)?.envelope;
          if (envelope !== undefined) toSelect.push([command.stageInstanceId, command.attempt, envelope]);
        } else if (command.type === "AcceptSendBack") {
          batch.push({
            type: "LoopSendBackAccepted",
            sourceId: command.sourceId,
            sourceAttempt: command.sourceAttempt,
            targetId: command.targetId,
            loopId: command.loopId,
            replayId: command.replayId,
            replayNumber: command.replayNumber,
          });
        } else if (command.type === "MintInstances") {
          batch.push({
            type: "InstancesMinted",
            emitterId: command.emitterId,
            emitterAttempt: command.emitterAttempt,
            catalogChildId: command.catalogChildId,
            instanceIds: command.instanceIds,
          });
        } else if (command.type === "RejectAfterSuccess") {
          batch.push({
            type: "AttemptRejectedAfterSuccess",
            stageInstanceId: command.stageInstanceId,
            attempt: command.attempt,
            code: command.code,
            reason: command.reason,
          });
        } else if (command.type === "ParkSendBack") {
          batch.push({
            type: "FeedbackLoopParked",
            sourceId: command.sourceId,
            sourceAttempt: command.sourceAttempt,
            loopId: command.loopId,
            targetId: command.targetId,
          });
        } else if (command.type === "ContinueLoop") {
          batch.push({
            type: "LoopContinued",
            sourceId: command.sourceId,
            sourceAttempt: command.sourceAttempt,
            loopId: command.loopId,
            by: "envelope",
          });
        } else if (command.type === "HaltScheduling") {
          batch.push({
            type: "SchedulingHalted",
            stageInstanceId: command.stageInstanceId,
            code: command.code,
            reason: command.reason,
          });
        }
      }

      if (batch.length > 0) {
        try {
          await engineAwait(() =>
            store.append(owner, runId, events[events.length - 1]!.seq, batch.map(stamp)),
          );
        } catch (error) {
          if (isConflict(error)) continue;
          throw error;
        }
        for (const [id, attempt, carry] of toLaunch) launch(id, attempt, carry);
      }
      for (const [id, attempt, mode, answers] of toResume) resume(id, attempt, mode, answers);
      if (routes !== undefined) {
        const dag = effectiveDag(pipeline, events);
        for (const [id, attempt, envelope] of toSelect) selectRoute(routes, dag, id, attempt, envelope);
      }
      if (batch.length > 0) continue;

      if (inFlight.size === 0) {
        if (
          [...folded.instances.values()].some(
            (inst) => inst.state === "waiting" || inst.state === "feedback_pending",
          )
        ) {
          await releaseWorkspace(events);
          return { status: "waiting" };
        }
        if ([...folded.instances.values()].some((inst) => inst.state === "recovery_pending")) {
          await releaseWorkspace(events);
          return { status: "recovery_pending" };
        }
        throw new EngineError("ENGINE_STALLED", [runId]);
      }
      await Promise.race(signal.aborted ? [...inFlight.values()] : [...inFlight.values(), aborted]);
    }
  } catch (error) {
    abandoned = true;
    throw error;
  } finally {
    attempts.abort();
    signal.removeEventListener("abort", wake);
  }
}
