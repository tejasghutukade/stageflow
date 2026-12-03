import { Effect } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { GitError } from "./errors.js";
export type GitFailure = GitError | UntypedFailure;

export function gitAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): GitFailure => toUntypedFailure(cause),
    }),
  );
}