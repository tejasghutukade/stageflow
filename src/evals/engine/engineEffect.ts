import { Context, Effect, Layer } from "effect";
import type { EngineIo, EvalEngine, EvalPlan } from "../types.js";

export class EvalEngineService extends Context.Service<
  EvalEngineService,
  {
    readonly run: (
      plan: EvalPlan,
      io: EngineIo,
      signal: AbortSignal,
    ) => Effect.Effect<void, Error>;
  }
>()("stageflow/EvalEngine") {}

export const evalEngineFromInstance = (engine: EvalEngine) =>
  Layer.succeed(EvalEngineService, {
    run: (plan, io, signal) =>
      Effect.tryPromise({
        try: (effectSignal) => engine.run(plan, io, AbortSignal.any([signal, effectSignal])),
        catch: (cause) => (cause instanceof Error ? cause : new Error("EVAL_ENGINE_ERROR")),
      }),
  });
