import { Effect } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { WorkshopBuildStoreError } from "./buildStore.js";
import type { WorkshopSessionStoreError } from "./sessionStore.js";
export type WorkshopFailure =
  | WorkshopSessionStoreError
  | WorkshopBuildStoreError
  | UntypedFailure;

export function workshopAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): WorkshopFailure => toUntypedFailure(cause),
    }),
  );
}