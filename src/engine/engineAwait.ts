import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { EngineError } from "./errors.js";
import { RunEventStoreError } from "./eventStore.js";

function preserveEngineError(cause: unknown): Error {
  if (cause instanceof RunEventStoreError || cause instanceof EngineError) return cause;
  if (cause instanceof Error) return cause;
  return new Error(String(cause));
}

export async function engineAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: preserveEngineError,
    }),
  );
}
