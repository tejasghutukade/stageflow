import { Effect, Fiber } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import { runWithTestClock, waitForEffect } from "./helpers/effectTest.js";

describe("effect test helpers", () => {
  it("runWithTestClock runs a fork and adjusts the clock without waiting", async () => {
    const started = Date.now();
    const value = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.sleep(60_000).pipe(Effect.as("slept")));
        yield* TestClock.adjust(60_000);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(value).toBe("slept");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("keeps a sleep pending one millisecond before the deadline", async () => {
    const result = await runWithTestClock(
      Effect.gen(function* () {
        let fired = false;
        yield* Effect.forkChild(
          Effect.sleep(1000).pipe(
            Effect.andThen(
              Effect.sync(() => {
                fired = true;
              }),
            ),
          ),
        );
        yield* TestClock.adjust(999);
        const before = fired;
        yield* TestClock.adjust(1);
        yield* Effect.yieldNow;
        return { before, after: fired };
      }),
    );
    expect(result).toEqual({ before: false, after: true });
  });

  it("waitForEffect resolves once the condition turns true", async () => {
    let calls = 0;
    await runWithTestClock(
      waitForEffect(
        Effect.sync(() => {
          calls += 1;
          return calls >= 4;
        }),
        { intervalMs: 20, timeoutMs: 1000 },
      ),
    );
    expect(calls).toBe(4);
  });

  it("waitForEffect fails when the condition never holds within the timeout", async () => {
    await expect(
      runWithTestClock(waitForEffect(Effect.succeed(false), { intervalMs: 50, timeoutMs: 200 })),
    ).rejects.toThrow("waitForEffect timed out after 200ms");
  });

  it("waitForEffect propagates a typed failure from the condition", async () => {
    await expect(
      runWithTestClock(waitForEffect(Effect.fail(new Error("probe failed")))),
    ).rejects.toThrow("probe failed");
  });
});
