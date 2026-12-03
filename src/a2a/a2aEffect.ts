import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { A2aApplicationError } from "./contracts.js";

export function a2aAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof A2aApplicationError) return cause;
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}