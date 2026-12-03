import { Deferred, Effect, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import { KeyedMutex } from "../src/effect/keyedMutex.js";

describe("KeyedMutex", () => {
  it("runs one key at a time in call order", async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    const program = Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        mutex.withLock(
          "k",
          Effect.gen(function* () {
            order.push("a:start");
            yield* Deferred.await(gate);
            order.push("a:end");
          }),
        ),
      );
      yield* Effect.yieldNow;
      const second = yield* Effect.forkChild(
        mutex.withLock("k", Effect.sync(() => order.push("b"))),
      );
      const third = yield* Effect.forkChild(
        mutex.withLock("k", Effect.sync(() => order.push("c"))),
      );
      yield* Effect.yieldNow;
      order.push("released");
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      yield* Fiber.join(third);
    });
    await Effect.runPromise(program);
    expect(order).toEqual(["a:start", "released", "a:end", "b", "c"]);
    expect(mutex.size).toBe(0);
  });

  it("runs different keys in parallel", async () => {
    const mutex = new KeyedMutex();
    const program = Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const started: string[] = [];
      const hold = (key: string) =>
        mutex.withLock(
          key,
          Effect.gen(function* () {
            started.push(key);
            yield* Deferred.await(gate);
          }),
        );
      const a = yield* Effect.forkChild(hold("a"));
      const b = yield* Effect.forkChild(hold("b"));
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const seen = [...started].sort();
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(a);
      yield* Fiber.join(b);
      return seen;
    });
    expect(await Effect.runPromise(program)).toEqual(["a", "b"]);
  });

  it("a failing holder does not block the next and cleans up", async () => {
    const mutex = new KeyedMutex();
    const failed = await Effect.runPromiseExit(mutex.withLock("k", Effect.fail("boom")));
    expect(failed._tag).toBe("Failure");
    const value = await Effect.runPromise(mutex.withLock("k", Effect.succeed(7)));
    expect(value).toBe(7);
    expect(mutex.size).toBe(0);
  });

  it("an interrupted waiter frees its place", async () => {
    const mutex = new KeyedMutex();
    const program = Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        mutex.withLock("k", Deferred.await(gate)),
      );
      yield* Effect.yieldNow;
      const waiter = yield* Effect.forkChild(mutex.withLock("k", Effect.succeed("w")));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(waiter);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(holder);
    });
    await Effect.runPromise(program);
    expect(mutex.size).toBe(0);
  });
});
