import { Effect } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { A2aApplicationError } from "./contracts.js";
import type { A2aManagementError } from "./management.js";
export type A2aFailure = A2aApplicationError | A2aManagementError | UntypedFailure;

export function a2aAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): A2aFailure => toUntypedFailure(cause),
    }),
  );
}