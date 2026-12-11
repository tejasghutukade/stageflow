import { Context, Effect, Layer } from "effect";
import { defineErrorTag, toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ClaimedTimer, TimerRecord, TimerStore } from "./timerStore.js";

export type TimerStoreErrorCode = "TIMER_CLAIM_LOST" | "TIMER_STORE_FAILED";

export class TimerStoreError extends Error {
  declare readonly _tag: "TimerStoreError";
  readonly code: TimerStoreErrorCode;

  constructor(message: string, code: TimerStoreErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TimerStoreError";
    this.code = code;
  }
}

defineErrorTag(TimerStoreError, "TimerStoreError");

export type TimerStoreFailure = TimerStoreError | UntypedFailure;

function asTimerFailure(cause: unknown): TimerStoreFailure {
  if (cause instanceof TimerStoreError) return cause;
  return toUntypedFailure(cause);
}

function attempt<A>(run: () => Promise<A>): Effect.Effect<A, TimerStoreFailure> {
  return Effect.tryPromise({ try: run, catch: asTimerFailure });
}

export class TimerStoreService extends Context.Service<
  TimerStoreService,
  {
    readonly set: (timer: TimerRecord) => Effect.Effect<void, TimerStoreFailure>;
    readonly cancel: (
      owner: OwnerScope,
      timerId: string,
    ) => Effect.Effect<void, TimerStoreFailure>;
    readonly claimDue: (input: {
      now: string;
      limit: number;
      leaseMs: number;
    }) => Effect.Effect<ClaimedTimer[], TimerStoreFailure>;
    readonly complete: (
      owner: OwnerScope,
      timerId: string,
      claimToken: string,
    ) => Effect.Effect<void, TimerStoreFailure>;
    readonly nextDueAt: () => Effect.Effect<string | undefined, TimerStoreFailure>;
  }
>()("stageflow/TimerStore") {}

export const timerStoreFromInstance = (store: TimerStore) =>
  Layer.succeed(TimerStoreService, {
    set: (timer) => attempt(() => store.set(timer)),
    cancel: (owner, timerId) => attempt(() => store.cancel(owner, timerId)),
    claimDue: (input) => attempt(() => store.claimDue(input)),
    complete: (owner, timerId, claimToken) => attempt(() => store.complete(owner, timerId, claimToken)),
    nextDueAt: () => attempt(() => store.nextDueAt()),
  });
