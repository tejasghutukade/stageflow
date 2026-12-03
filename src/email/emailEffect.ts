import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { EmailError } from "./port.js";

export function emailAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof EmailError) return cause;
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}