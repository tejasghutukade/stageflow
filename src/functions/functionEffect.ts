import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";

export function functionAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof Error && cause.name === "FunctionError") return cause;
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}