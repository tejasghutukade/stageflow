import { Effect } from "effect";
import { toUntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";

export function operatorAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: toUntypedFailure,
    }),
  );
}