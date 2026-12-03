import { Context, Effect, Layer } from "effect";
import type { BrowserEnv, BrowserRunner } from "./browserHost.js";

type BrowserRunResult = Awaited<ReturnType<BrowserRunner>>;

export class BrowserRunnerService extends Context.Service<
  BrowserRunnerService,
  {
    readonly run: (
      args: string[],
      env: BrowserEnv,
      options?: { timeoutMs?: number },
    ) => Effect.Effect<BrowserRunResult, Error>;
  }
>()("stageflow/BrowserRunner") {}

export const browserRunnerFromInstance = (runner: BrowserRunner) =>
  Layer.succeed(BrowserRunnerService, {
    run: (args, env, options) =>
      Effect.tryPromise({
        try: () => runner(args, env, options),
        catch: (cause) => (cause instanceof Error ? cause : new Error("browser runner failed")),
      }),
  });
