import { Cause, Effect, Exit, type ManagedRuntime, Option, Queue, Stream } from "effect";
import { sleepWithSignal } from "../effect/time.js";
import type { RunProjection } from "../projection/projectRun.js";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { getRunChangeBusFromWrappedStore } from "../runtime/runChangeBus.js";
import { mapStoreLookupError } from "../server/operatorResults.js";
import { projectRun } from "../projection/projectRun.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type WaitUntil = "any" | "waiting" | "terminal";

export type WaitReason = "waiting" | "terminal" | "timeout" | "already";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 240_000;
export const POLL_INTERVAL_MS = 250;
export const PROGRESS_EVERY_MS = 2_000;

export type WaitRunProgressInfo = {
  progress: number;
  message: string;
};

export type WaitRunSuccess = {
  ok: true;
  reason: WaitReason;
  elapsed_ms: number;
  until: WaitUntil;
  run: RunProjection;
};

export type WaitRunFailure = {
  ok: false;
  error: string;
  status?: number;
  code?: string;
};

export type WaitRunResult = WaitRunSuccess | WaitRunFailure;

export type WaitRunOpts = {
  store: Pick<RunStore, "readRun">;
  /** The run's owner. */
  owner: OwnerScope;
  runId: string;
  timeoutMs?: number;
  until?: WaitUntil;
  signal?: AbortSignal;
  runtime?: ManagedRuntime.ManagedRuntime<RunStoreService, never>;
  onProgress?: (info: WaitRunProgressInfo) => void | Promise<void>;
};

export function clampTimeoutMs(
  timeoutMs: number | undefined,
): { ok: true; value: number } | { ok: false; error: string } {
  const value = timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : timeoutMs;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_MS
  ) {
    return {
      ok: false,
      error: `timeout_ms must be in (0, ${MAX_TIMEOUT_MS}]`,
    };
  }
  return { ok: true, value };
}

export function isWaitingProjection(
  projection: Pick<
    RunProjection,
    "waiting_stage_ids" | "waiting_stage_id" | "stages"
  >,
): boolean {
  if (
    projection.waiting_stage_ids !== undefined &&
    projection.waiting_stage_ids.length > 0
  ) {
    return true;
  }
  if (projection.waiting_stage_id !== undefined) {
    return true;
  }
  return projection.stages.some((s) => s.status === "waiting_for_input");
}

export function isTerminalProjection(
  projection: Pick<RunProjection, "status">,
): boolean {
  return (
    projection.status === "succeeded" ||
    projection.status === "failed" ||
    projection.status === "cancelled"
  );
}

export function classifyWaitWake(
  projection: Pick<
    RunProjection,
    "status" | "waiting_stage_ids" | "waiting_stage_id" | "stages"
  >,
  until: WaitUntil,
  hadWaited: boolean,
): Exclude<WaitReason, "timeout"> | null {
  const waiting = isWaitingProjection(projection);
  const terminal = isTerminalProjection(projection);

  let matched: "waiting" | "terminal" | null = null;
  if (until === "waiting") {
    if (waiting) matched = "waiting";
    else if (terminal) matched = "terminal";
  } else if (until === "terminal") {
    if (terminal) matched = "terminal";
  } else if (waiting) {
    matched = "waiting";
  } else if (terminal) {
    matched = "terminal";
  }

  if (matched === null) return null;
  return hadWaited ? matched : "already";
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return sleepWithSignal(ms, signal);
}

export async function waitRun(opts: WaitRunOpts): Promise<WaitRunResult> {
  const untilVal: WaitUntil = opts.until ?? "any";
  const clamped = clampTimeoutMs(opts.timeoutMs);
  if (!clamped.ok) {
    return { ok: false, error: clamped.error, status: 400 };
  }

  const signal = opts.signal;
  const aborted: WaitRunFailure = { ok: false, error: "wait aborted", code: "aborted" };
  if (signal?.aborted) {
    return aborted;
  }

  const timeoutMs = clamped.value;
  const started = Date.now();
  let hadWaited = false;
  let pollCount = 0;
  let lastProgressAt = 0;

  const readOnce = Effect.gen(function* () {
    const runStore = yield* RunStoreService;
    return yield* runStore.readRun(opts.owner, opts.runId);
  }).pipe(
    Effect.map((detail) => ({ ok: true as const, detail })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
  );

  const step = (): Effect.Effect<WaitStep, never, RunStoreService> =>
    Effect.gen(function* () {
      const read = yield* readOnce;
      if (!read.ok) {
        const mapped = mapStoreLookupError(read.error, { policy: "run" });
        return {
          done: true as const,
          result: { ok: false as const, error: mapped.error, status: mapped.status },
        };
      }
      const run = projectRun(read.detail);
      const wake = classifyWaitWake(run, untilVal, hadWaited);
      const elapsed_ms = Date.now() - started;
      if (wake !== null) {
        return {
          done: true as const,
          result: { ok: true as const, reason: wake, elapsed_ms, until: untilVal, run },
        };
      }
      if (elapsed_ms >= timeoutMs) {
        return {
          done: true as const,
          result: { ok: true as const, reason: "timeout" as const, elapsed_ms, until: untilVal, run },
        };
      }
      if (opts.onProgress && elapsed_ms - lastProgressAt >= PROGRESS_EVERY_MS) {
        try {
          const maybe = opts.onProgress({
            progress: pollCount,
            message: `waiting until=${untilVal} elapsed_ms=${elapsed_ms}`,
          });
          void Promise.resolve(maybe).catch(() => {});
        } catch {
        }
        lastProgressAt = elapsed_ms;
      }
      hadWaited = true;
      pollCount += 1;
      return { done: false as const };
    });

  const bus = getRunChangeBusFromWrappedStore(opts.store as RunStore);
  const busWakes: Stream.Stream<void> =
    bus === undefined
      ? Stream.empty
      : Stream.callback<void>(
          (queue) =>
            Effect.acquireRelease(
              Effect.sync(() =>
                bus.on((event) => {
                  if (event.runId === opts.runId) Queue.offerUnsafe(queue, undefined);
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            ),
          { bufferSize: 1, strategy: "sliding" },
        );
  const pollWakes: Stream.Stream<void> = Stream.fromEffectRepeat(Effect.sleep(POLL_INTERVAL_MS));
  const deadline: Stream.Stream<void> = Stream.fromEffect(Effect.sleep(timeoutMs));

  const program = Stream.make<void[]>(undefined).pipe(
    Stream.concat(Stream.merge(Stream.merge(pollWakes, busWakes), deadline)),
    Stream.mapEffect(step),
    Stream.takeUntil((s) => s.done),
    Stream.runLast,
  );

  const runOptions = signal === undefined ? undefined : { signal };
  const exit = await (opts.runtime !== undefined
    ? opts.runtime.runPromiseExit(program, runOptions)
    : Effect.runPromiseExit(
        program.pipe(Effect.provide(runStoreFromInstance(opts.store as RunStore))),
        runOptions,
      ));

  if (Exit.isFailure(exit)) {
    if (signal?.aborted || Cause.hasInterrupts(exit.cause)) {
      return aborted;
    }
    const mapped = mapStoreLookupError(Cause.squash(exit.cause), { policy: "run" });
    return { ok: false, error: mapped.error, status: mapped.status };
  }
  const last = exit.value;
  if (Option.isSome(last) && last.value.done) {
    return last.value.result;
  }
  return aborted;
}

type WaitStep = { done: false } | { done: true; result: WaitRunResult };
