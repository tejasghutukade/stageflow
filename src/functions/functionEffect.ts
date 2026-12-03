import { Effect } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { FunctionError } from "./service.js";
export type FunctionFailure = FunctionError | UntypedFailure;

export function functionAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): FunctionFailure => toUntypedFailure(cause),
    }),
  );
}