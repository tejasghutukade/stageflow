import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { ConsumerAccessError } from "./types.js";

export function identityAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof ConsumerAccessError) return cause;
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}