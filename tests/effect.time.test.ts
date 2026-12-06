import { Effect, Fiber } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import {
  abortedError,
  sleepWithSignal,
  unrefSleep,
  withDeadline,
} from "../src/effect/time.js";

describe("effect time helpers", () => {
  it("sleeps and resolves on expiry", async () => {
    await expect(sleepWithSignal(5)).resolves.toBeUndefined();
  });

  it("rejects with the aborted shape when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleepWithSignal(1000, controller.signal)).rejects.toMatchObject({
      message: "aborted",
      code: "aborted",
    });
  });

  it("rejects with the aborted shape when aborted mid-sleep", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = sleepWithSignal(10_000, controller.signal);
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("builds the aborted error shape", () => {
    expect(abortedError()).toMatchObject({ message: "aborted", code: "aborted" });
  });

  it("maps a deadline to the supplied value on TestClock", async () => {
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        withDeadline(Effect.sleep(5000).pipe(Effect.as("done")), 1000, () => "timeout"),
      );
      yield* TestClock.adjust(1000);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()));
    expect(await Effect.runPromise(program)).toBe("timeout");
  });

  it("returns the value when the work beats the deadline on TestClock", async () => {
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        withDeadline(Effect.sleep(100).pipe(Effect.as("done")), 1000, () => "timeout"),
      );
      yield* TestClock.adjust(100);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()));
    expect(await Effect.runPromise(program)).toBe("done");
  });

  it("keeps a typed failure that is not a timeout", async () => {
    const program = withDeadline(Effect.fail("boom" as const), 1000, () => "timeout");
    await expect(Effect.runPromise(program)).rejects.toBe("boom");
  });

  it("unrefSleep resolves after the delay", async () => {
    await Effect.runPromise(unrefSleep(5));
  });
});
