import { Effect } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { ConsumerAccessError } from "./types.js";
export type IdentityFailure = ConsumerAccessError | UntypedFailure;

export function identityAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): IdentityFailure => toUntypedFailure(cause),
    }),
  );
}