import { Context, Effect, Layer, ManagedRuntime } from "effect";
import { describe, expect, it } from "vitest";
import { runEffect, runEffectOn } from "../src/effect/runEffect.js";

class Greeter extends Context.Service<Greeter, { readonly greet: () => Effect.Effect<string> }>()(
  "test/Greeter",
) {}

class CodedError extends Error {
  readonly code = "CODED";
}

const greeterLayer = Layer.succeed(Greeter, { greet: () => Effect.succeed("hi") });

describe("runEffectOn", () => {
  it("returns the success value from the runtime layer", async () => {
    const runtime = ManagedRuntime.make(greeterLayer);
    try {
      const value = await runEffectOn(
        runtime,
        Effect.gen(function* () {
          const greeter = yield* Greeter;
          return yield* greeter.greet();
        }),
      );
      expect(value).toBe("hi");
    } finally {
      await runtime.dispose();
    }
  });

  it("rethrows a typed Error failure as the same instance", async () => {
    const runtime = ManagedRuntime.make(greeterLayer);
    const error = new CodedError("x");
    try {
      await expect(runEffectOn(runtime, Effect.fail(error))).rejects.toBe(error);
    } finally {
      await runtime.dispose();
    }
  });

  it("wraps a string failure in an Error", async () => {
    const runtime = ManagedRuntime.make(greeterLayer);
    try {
      const caught = await runEffectOn(runtime, Effect.fail("code")).catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("code");
    } finally {
      await runtime.dispose();
    }
  });

  it("maps a defect to the thrown Error", async () => {
    const runtime = ManagedRuntime.make(greeterLayer);
    const error = new Error("boom");
    try {
      await expect(runEffectOn(runtime, Effect.die(error))).rejects.toBe(error);
    } finally {
      await runtime.dispose();
    }
  });

  it("maps a layer build failure to an Error", async () => {
    const failing = Layer.effect(Greeter, Effect.fail(new CodedError("build")));
    const runtime = ManagedRuntime.make(failing);
    try {
      await expect(
        runEffectOn(
          runtime,
          Effect.flatMap(Greeter, (g) => g.greet()),
        ),
      ).rejects.toMatchObject({ code: "CODED", message: "build" });
    } finally {
      await runtime.dispose();
    }
  });

  it("rejects when the signal aborts the run", async () => {
    const runtime = ManagedRuntime.make(greeterLayer);
    const controller = new AbortController();
    try {
      const pending = runEffectOn(runtime, Effect.never, { signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(Error);
    } finally {
      await runtime.dispose();
    }
  });

  it("does not build the layer before the first run and releases it on dispose", async () => {
    let acquired = 0;
    let released = 0;
    const layer = Layer.effect(
      Greeter,
      Effect.acquireRelease(
        Effect.sync(() => {
          acquired += 1;
          return { greet: () => Effect.succeed("x") };
        }),
        () =>
          Effect.sync(() => {
            released += 1;
          }),
      ),
    );
    const runtime = ManagedRuntime.make(layer);
    expect(acquired).toBe(0);
    await runEffectOn(runtime, Effect.asVoid(Greeter));
    expect(acquired).toBe(1);
    await runtime.dispose();
    expect(released).toBe(1);
  });
});

describe("runEffect without a runtime", () => {
  it("still works with a full provide", async () => {
    const value = await runEffect(
      Effect.flatMap(Greeter, (g) => g.greet()).pipe(Effect.provide(greeterLayer)),
    );
    expect(value).toBe("hi");
  });
});

describe("runEffect interruption", () => {
  it("interrupts the effect when the run signal aborts", async () => {
    let interrupted = false;
    const controller = new AbortController();
    const pending = runEffect(
      Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
      ),
      { signal: controller.signal },
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(interrupted).toBe(true);
  });

  it("runs normally when the signal never aborts", async () => {
    const controller = new AbortController();
    await expect(runEffect(Effect.succeed(7), { signal: controller.signal })).resolves.toBe(7);
  });

  it("rejects with an aborted error when the effect is only interrupted", async () => {
    await expect(runEffect(Effect.interrupt)).rejects.toMatchObject({ code: "aborted" });
  });

  it("rejects with an aborted error when the run signal aborts", async () => {
    const runtime = ManagedRuntime.make(greeterLayer);
    try {
      const controller = new AbortController();
      const pending = runEffectOn(runtime, Effect.never, { signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "aborted" });
    } finally {
      await runtime.dispose();
    }
  });
});
