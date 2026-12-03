import { Effect, Exit, Scope } from "effect";

export type StartupUnwind = {
  add(release: () => unknown): void;
  unwind(cause: unknown): void;
};

export function createStartupUnwind(): StartupUnwind {
  const scope = Scope.makeUnsafe("sequential");
  return {
    add(release) {
      Effect.runSync(
        Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            try {
              void Promise.resolve(release()).catch(() => undefined);
            } catch {
              return;
            }
          }),
        ),
      );
    },
    unwind(cause) {
      Effect.runSync(Scope.close(scope, Exit.fail(cause)));
    },
  };
}
