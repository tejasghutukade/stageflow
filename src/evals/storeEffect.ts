import { Context, Effect, Layer } from "effect";
import { runStoreAttempt, type RunStoreFailure } from "../runstore/runStoreEffect.js";
import type { EvalStorePort } from "./storePort.js";

type EffectPort<P> = {
  readonly [K in keyof P]: P[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Effect.Effect<R, RunStoreFailure>
    : never;
};

/** `EvalStorePort` for callers that run in Effect: the same methods, owner first, failing with `RunStoreFailure`. */
export class EvalStoreService extends Context.Service<EvalStoreService, EffectPort<EvalStorePort>>()(
  "stageflow/EvalStore",
) {}

const METHODS = [
  "createEvalRun",
  "insertEvalCases",
  "upsertEvalResult",
  "updateEvalRunProgress",
  "finishEvalRun",
  "getEvalRun",
  "getEvalRunByNumber",
  "listEvalRuns",
  "listEvalResults",
  "getEvalResultsForCase",
  "getEvalCases",
  "putEvalReview",
  "getEvalReviews",
  "putEvalGraderLabel",
  "listEvalGraderLabels",
  "listGradedResultKeys",
  "listEvalGraderLabelsForEval",
  "insertEvalCalibration",
  "listEvalCalibrations",
  "listFailureTypes",
  "recordGraderVersions",
  "deleteEvalRun",
  "listEvalSubjectRefs",
  "upsertEvalSuggestions",
  "listEvalSuggestions",
  "dismissEvalSuggestions",
  "acceptEvalSuggestions",
  "listEvalOwners",
] as const satisfies ReadonlyArray<keyof EvalStorePort>;

type MissingMethods = Exclude<keyof EvalStorePort, (typeof METHODS)[number]>;
const everyMethodListed: [MissingMethods] extends [never] ? true : MissingMethods = true;
void everyMethodListed;

export function evalStoreFromInstance(store: EvalStorePort) {
  const service = Object.fromEntries(
    METHODS.map((name) => [
      name,
      (...args: unknown[]) =>
        runStoreAttempt(() => (store[name] as (...a: unknown[]) => Promise<unknown>).apply(store, args)),
    ]),
  ) as unknown as EffectPort<EvalStorePort>;
  return Layer.succeed(EvalStoreService, service);
}
