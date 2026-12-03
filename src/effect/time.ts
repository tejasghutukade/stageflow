import { Cause, Effect, Exit } from "effect";

export function abortedError(): Error & { code: "aborted" } {
  return Object.assign(new Error("aborted"), { code: "aborted" as const });
}

export async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw abortedError();
  }
  const exit = await Effect.runPromiseExit(
    Effect.sleep(ms),
    signal === undefined ? undefined : { signal },
  );
  if (Exit.isFailure(exit)) {
    throw abortedError();
  }
}

export function withDeadline<A, E, B>(
  effect: Effect.Effect<A, E>,
  ms: number,
  onTimeout: () => B,
): Effect.Effect<A | B, Exclude<E, Cause.TimeoutError>> {
  return effect.pipe(
    Effect.timeout(ms),
    Effect.catch((error: E | Cause.TimeoutError) =>
      Cause.isTimeoutError(error)
        ? Effect.sync(onTimeout)
        : Effect.fail(error as Exclude<E, Cause.TimeoutError>),
    ),
  );
}

export function unrefSleep(ms: number): Effect.Effect<void> {
  return Effect.callback((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    timer.unref?.();
    return Effect.sync(() => {
      clearTimeout(timer);
    });
  });
}
