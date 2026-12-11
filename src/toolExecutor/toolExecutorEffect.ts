import { Context, Effect, Layer } from "effect";
import type { ExecResult, ToolAccessMode, ToolExecInput, ToolExecutor } from "./types.js";

export class ToolExecutorService extends Context.Service<
  ToolExecutorService,
  {
    readonly exec: (input: ToolExecInput) => Effect.Effect<ExecResult, Error>;
    readonly readFile: (path: string) => Effect.Effect<Buffer, Error>;
    readonly writeFile: (path: string, content: string) => Effect.Effect<void, Error>;
    readonly mkdir: (path: string) => Effect.Effect<void, Error>;
    readonly access: (path: string, mode?: ToolAccessMode) => Effect.Effect<void, Error>;
  }
>()("stageflow/ToolExecutor") {}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function toolExecutorFromInstance(executor: ToolExecutor) {
  return Layer.succeed(ToolExecutorService, {
    exec: (input) => Effect.tryPromise({ try: () => executor.exec(input), catch: asError }),
    readFile: (path) => Effect.tryPromise({ try: () => executor.readFile(path), catch: asError }),
    writeFile: (path, content) =>
      Effect.tryPromise({ try: () => executor.writeFile(path, content), catch: asError }),
    mkdir: (path) => Effect.tryPromise({ try: () => executor.mkdir(path), catch: asError }),
    access: (path, mode) => Effect.tryPromise({ try: () => executor.access(path, mode), catch: asError }),
  });
}
