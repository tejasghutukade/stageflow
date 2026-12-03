import { Context, Effect, Layer } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../../effect/errorTag.js";
import type { EngineIo, EvalEngine, EvalPlan } from "../types.js";
import type { EngineError } from "./promptfoo/errors.js";

export type EvalEngineFailure = EngineError | UntypedFailure;

export class EvalEngineService extends Context.Service<
  EvalEngineService,
  {
    readonly run: (
      plan: EvalPlan,
      io: EngineIo,
      signal: AbortSignal,
    ) => Effect.Effect<void, EvalEngineFailure>;
  }
>()("stageflow/EvalEngine") {}

export const evalEngineFromInstance = (engine: EvalEngine) =>
  Layer.succeed(EvalEngineService, {
    run: (plan, io, signal) =>
      Effect.tryPromise({
        try: (effectSignal) => engine.run(plan, io, AbortSignal.any([signal, effectSignal])),
        catch: (cause): EvalEngineFailure => toUntypedFailure(cause, "EVAL_ENGINE_ERROR"),
      }),
  });
