import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";

export function runGenUiPort<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
}