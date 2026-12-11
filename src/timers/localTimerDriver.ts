import { Cause, Clock, Effect, Exit, Scope } from "effect";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { runEffect } from "../effect/runEffect.js";
import { unrefSleep } from "../effect/time.js";
import type { ClaimedTimer, TimerKind, TimerRecord, TimerStore } from "./timerStore.js";
import { TimerStoreService, timerStoreFromInstance } from "./timerStoreEffect.js";

export type TimerHandler = (
  timer: TimerRecord,
) => Effect.Effect<void, unknown, TimerStoreService | RunStoreService>;

export const DEFAULT_TIMER_MAX_SLEEP_MS = 60_000;
export const DEFAULT_TIMER_LEASE_MS = 5 * 60_000;
const CLAIM_BATCH = 25;
/** How soon to look again when the only due timers are held by a live claim. */
const CLAIMED_RECHECK_MS = 1_000;

export type LocalTimerDriverInput = {
  store: TimerStore;
  runStore: RunStore;
  handlers: Record<TimerKind, TimerHandler>;
  /** Re-check the store at least this often. Default 60 000. */
  maxSleepMs?: number;
  /** How long a claim holds a timer before another claim may take it. Default 5 minutes. */
  leaseMs?: number;
  /** Receives a code and a timer id, never a payload. Default: `console.error`. */
  logError?: (message: string) => void;
};

export type LocalTimerDriver = {
  /** Start the background fiber. No-op when already started. */
  start(): Promise<void>;
  /** Interrupt the fiber and wait for it. Safe when stopped; `start()` works again afterwards. */
  stop(): Promise<void>;
  /** Wake the driver early, for example after something called `set`. */
  poke(): void;
  /** The same operations as Effects, running on the caller's `Clock` (tests use `TestClock`). */
  readonly effects: { start: Effect.Effect<void>; stop: Effect.Effect<void> };
};

function failureCode(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (squashed !== null && typeof squashed === "object") {
    const record = squashed as { code?: unknown; _tag?: unknown; name?: unknown };
    if (typeof record.code === "string") return record.code;
    if (typeof record._tag === "string") return record._tag;
    if (typeof record.name === "string") return record.name;
  }
  return "UNKNOWN";
}

/**
 * Runs durable timers in this process. One background fiber claims what is due,
 * runs each handler, completes the timer, then sleeps until the next due time
 * (capped at `maxSleepMs`). Overdue timers after a restart fire once.
 *
 * A handler that recurs calls `TimerStoreService.set` with the next `dueAt`
 * before it returns; `complete` then leaves the new row. A handler failure is
 * logged and the timer is completed: re-setting is the handler's job.
 */
export function createLocalTimerDriver(input: LocalTimerDriverInput): LocalTimerDriver {
  const maxSleepMs = input.maxSleepMs ?? DEFAULT_TIMER_MAX_SLEEP_MS;
  const leaseMs = input.leaseMs ?? DEFAULT_TIMER_LEASE_MS;
  const logError =
    input.logError ??
    ((message: string) => {
      console.error(message);
    });
  const storeLayer = timerStoreFromInstance(input.store);
  const runStoreLayer = runStoreFromInstance(input.runStore);

  let scope: Scope.Closeable | undefined;
  let poked = false;
  let wake: (() => void) | undefined;

  const waitForPoke = Effect.callback<void>((resume) => {
    wake = () => resume(Effect.void);
    return Effect.sync(() => {
      wake = undefined;
    });
  });

  const runOne = (timer: ClaimedTimer) =>
    Effect.gen(function* () {
      const store = yield* TimerStoreService;
      const handler = input.handlers[timer.kind];
      const exit = yield* Effect.exit(
        Effect.suspend(() => handler(timer)).pipe(Effect.provide(runStoreLayer)),
      );
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
        logError(`timer ${timer.timerId} (${timer.kind}) failed: ${failureCode(exit.cause)}`);
      }
      yield* store.complete(timer.owner, timer.timerId, timer.claimToken);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.sync(() => {
              logError(`timer ${timer.timerId} (${timer.kind}) not completed: ${failureCode(cause)}`);
            }),
      ),
    );

  /** Claim what is due and run it. Returns how many timers ran. */
  const runDue = Effect.gen(function* () {
    const store = yield* TimerStoreService;
    const now = yield* Clock.currentTimeMillis;
    const claimed = yield* store.claimDue({
      now: new Date(now).toISOString(),
      limit: CLAIM_BATCH,
      leaseMs,
    });
    for (const timer of claimed) yield* runOne(timer);
    return claimed.length;
  });

  const pass = Effect.gen(function* () {
    const store = yield* TimerStoreService;
    const ran = yield* runDue;
    if (ran > 0) return;
    const now = yield* Clock.currentTimeMillis;
    const next = yield* store.nextDueAt();
    let sleepMs = maxSleepMs;
    if (next !== undefined) {
      const untilNext = Date.parse(next) - now;
      // Due but unclaimable (a live claim elsewhere): look again soon rather than spin.
      sleepMs = Math.min(maxSleepMs, untilNext > 0 ? untilNext : CLAIMED_RECHECK_MS);
    }
    if (poked) {
      poked = false;
      return;
    }
    yield* Effect.raceFirst(unrefSleep(sleepMs), waitForPoke);
    poked = false;
  });

  // A failing pass (for example the store is unreachable) is logged and retried after a pause;
  // only interruption ends the fiber.
  const loop = pass.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => {
            logError(`timer driver pass failed: ${failureCode(cause)}`);
          }).pipe(Effect.andThen(unrefSleep(maxSleepMs))),
    ),
    Effect.forever,
    Effect.provide(storeLayer),
  );

  const startEffect = Effect.gen(function* () {
    if (scope !== undefined) return;
    const owned = yield* Scope.make();
    scope = owned;
    poked = false;
    yield* Effect.forkIn(loop, owned);
  });

  const stopEffect = Effect.gen(function* () {
    const owned = scope;
    if (owned === undefined) return;
    scope = undefined;
    wake = undefined;
    yield* Scope.close(owned, Exit.void);
  });

  return {
    start: () => runEffect(startEffect),
    stop: () => runEffect(stopEffect),
    poke() {
      poked = true;
      wake?.();
    },
    effects: { start: startEffect, stop: stopEffect },
  };
}
