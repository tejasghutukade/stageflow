import { Cause, Effect, Exit, type ManagedRuntime } from "effect";

export async function runEffect<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw errorFromSquash(Cause.squash(exit.cause));
}

export async function runEffectOn<A, E, R, ER>(
  runtime: ManagedRuntime.ManagedRuntime<R, ER>,
  effect: Effect.Effect<A, E, R>,
  options?: Effect.RunOptions,
): Promise<A> {
  const exit = await runtime.runPromiseExit(effect, options);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw errorFromSquash(Cause.squash(exit.cause));
}

function errorFromSquash(squashed: unknown): Error {
  if (squashed instanceof Error) {
    return squashed;
  }
  if (typeof squashed === "string") {
    return new Error(squashed);
  }
  return new Error("Effect failed");
}
