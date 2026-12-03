import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";

export function workshopAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}