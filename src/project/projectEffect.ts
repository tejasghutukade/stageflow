import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";

export function projectAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
}