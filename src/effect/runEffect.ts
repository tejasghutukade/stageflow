import { Cause, Effect, Exit, type ManagedRuntime } from "effect";
import { abortedError } from "./time.js";

export async function runEffect<A, E>(
  effect: Effect.Effect<A, E>,
  options?: Effect.RunOptions,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect, options);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw errorFromCause(exit.cause);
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
  throw errorFromCause(exit.cause);
}

function errorFromCause<E>(cause: Cause.Cause<E>): Error {
  if (Cause.hasInterruptsOnly(cause)) return abortedError();
  return errorFromSquash(Cause.squash(cause));
}

function errorFromSquash(squashed: unknown): Error {
  if (squashed instanceof Error) {
    return squashed;
  }
  if (typeof squashed === "string") {
    return new Error(squashed);
  }
  return new Error("Effect failed", { cause: squashed });
}
