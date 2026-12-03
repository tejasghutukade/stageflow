import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { GitError } from "./errors.js";

export function gitAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof GitError) return cause;
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}