import { Cause, Effect, Exit } from "effect";

export async function runEffect<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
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
