import { Effect } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { EmailError } from "./port.js";
export type EmailFailure = EmailError | UntypedFailure;

export function emailAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): EmailFailure => toUntypedFailure(cause),
    }),
  );
}