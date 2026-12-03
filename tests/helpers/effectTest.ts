import { Effect, Fiber, type Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";

export function runWithTestClock<A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | TestClock.TestClock>,
): Promise<A> {
  return Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));
}

export interface WaitForEffectOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

export function waitForEffect<E, R>(
  condition: Effect.Effect<boolean, E, R>,
  options: WaitForEffectOptions = {},
): Effect.Effect<void, E | Error, R | TestClock.TestClock> {
  const intervalMs = options.intervalMs ?? 20;
  const timeoutMs = options.timeoutMs ?? 8000;
  return Effect.gen(function* () {
    let finished = false;
    const poller = yield* Effect.forkChild(
      Effect.gen(function* () {
        let elapsed = 0;
        while (!(yield* condition)) {
          if (elapsed >= timeoutMs) {
            return yield* Effect.fail(new Error(`waitForEffect timed out after ${timeoutMs}ms`));
          }
          yield* Effect.sleep(intervalMs);
          elapsed += intervalMs;
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finished = true;
          }),
        ),
      ),
    );
    while (!finished) {
      yield* Effect.yieldNow;
      if (finished) break;
      yield* TestClock.adjust(intervalMs);
    }
    yield* Fiber.join(poller);
  });
}
