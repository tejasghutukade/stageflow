import { Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import type { RunStore } from "../src/runstore/port.js";
import { createLocalTimerDriver, type TimerHandler } from "../src/timers/localTimerDriver.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { TimerStoreService } from "../src/timers/timerStoreEffect.js";
import { TIMER_KINDS, type TimerKind, type TimerRecord } from "../src/timers/timerStore.js";
import { runWithTestClock, waitForEffect } from "./helpers/effectTest.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const runStore = {} as unknown as RunStore;

function iso(offsetMs: number): string {
  return new Date(T0 + offsetMs).toISOString();
}

function timer(timerId: string, offsetMs: number, kind: TimerKind = "trigger.schedule"): TimerRecord {
  return { owner: LOCAL_OWNER, timerId, kind, dueAt: iso(offsetMs), payload: { timerId } };
}

function handlersFor(handler: TimerHandler): Record<TimerKind, TimerHandler> {
  return Object.fromEntries(TIMER_KINDS.map((kind) => [kind, handler])) as Record<TimerKind, TimerHandler>;
}

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
});

describe("local timer driver", () => {
  it("fires a timer at its dueAt and removes it", async () => {
    const store = new MemoryTimerStore();
    const fired: string[] = [];
    const driver = createLocalTimerDriver({
      store,
      runStore,
      handlers: handlersFor((t) => Effect.sync(() => void fired.push(t.timerId))),
    });
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* Effect.promise(() => store.set(timer("a", 10_000)));
        yield* driver.effects.start;
        yield* TestClock.adjust(9_000);
        yield* settle;
        expect(fired).toEqual([]);
        yield* TestClock.adjust(1_000);
        yield* waitForEffect(Effect.sync(() => fired.length === 1));
        expect(fired).toEqual(["a"]);
        yield* waitForEffect(Effect.promise(async () => (await store.nextDueAt()) === undefined));
        yield* driver.effects.stop;
      }),
    );
  });

  it("wakes early on poke", async () => {
    const store = new MemoryTimerStore();
    const fired: string[] = [];
    const driver = createLocalTimerDriver({
      store,
      runStore,
      handlers: handlersFor((t) => Effect.sync(() => void fired.push(t.timerId))),
    });
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* driver.effects.start;
        yield* settle;
        yield* Effect.promise(() => store.set(timer("now", 0)));
        driver.poke();
        yield* settle;
        yield* waitForEffect(Effect.sync(() => fired.length === 1), { intervalMs: 1 });
        expect(fired).toEqual(["now"]);
        yield* driver.effects.stop;
      }),
    );
  });

  it("caps its sleep at maxSleepMs", async () => {
    const store = new MemoryTimerStore();
    const fired: string[] = [];
    const driver = createLocalTimerDriver({
      store,
      runStore,
      maxSleepMs: 1_000,
      handlers: handlersFor((t) => Effect.sync(() => void fired.push(t.timerId))),
    });
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* driver.effects.start;
        yield* settle;
        // Added behind the driver's back (no poke), due before the cap elapses.
        yield* Effect.promise(() => store.set(timer("late", 500)));
        yield* TestClock.adjust(999);
        yield* settle;
        expect(fired).toEqual([]);
        yield* TestClock.adjust(1);
        yield* waitForEffect(Effect.sync(() => fired.length === 1), { intervalMs: 1 });
        yield* driver.effects.stop;
      }),
    );
  });

  it("a failing handler does not stop other timers, and the failed timer is completed", async () => {
    const store = new MemoryTimerStore();
    const fired: string[] = [];
    const errors: string[] = [];
    const driver = createLocalTimerDriver({
      store,
      runStore,
      logError: (m) => errors.push(m),
      handlers: handlersFor((t) => {
        if (t.timerId === "fails") return Effect.fail(Object.assign(new Error("boom secret-payload"), { code: "BOOM" }));
        if (t.timerId === "dies") return Effect.die(new Error("defect"));
        return Effect.sync(() => void fired.push(t.timerId));
      }),
    });
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* Effect.promise(async () => {
          await store.set(timer("fails", -3));
          await store.set(timer("dies", -2));
          await store.set(timer("ok", -1));
        });
        yield* driver.effects.start;
        yield* waitForEffect(Effect.sync(() => fired.length === 1), { intervalMs: 1 });
        yield* waitForEffect(Effect.promise(async () => (await store.nextDueAt()) === undefined), { intervalMs: 1 });
        expect(errors).toHaveLength(2);
        expect(errors[0]).toContain("fails");
        expect(errors[0]).toContain("BOOM");
        expect(errors.join("\n")).not.toContain("secret-payload");
        yield* driver.effects.stop;
      }),
    );
  });

  it("a recurring handler that re-sets keeps its new row", async () => {
    const store = new MemoryTimerStore();
    const fired: number[] = [];
    const driver = createLocalTimerDriver({
      store,
      runStore,
      handlers: handlersFor((t) =>
        Effect.gen(function* () {
          const timers = yield* TimerStoreService;
          yield* timers.set({ ...t, dueAt: new Date(Date.parse(t.dueAt) + 60_000).toISOString() });
          fired.push(fired.length);
        }),
      ),
    });
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* Effect.promise(() => store.set(timer("recur", 0)));
        yield* driver.effects.start;
        yield* waitForEffect(Effect.sync(() => fired.length === 1), { intervalMs: 1 });
        yield* waitForEffect(Effect.promise(async () => (await store.nextDueAt()) === iso(60_000)), { intervalMs: 1 });
        yield* TestClock.adjust(60_000);
        yield* waitForEffect(Effect.sync(() => fired.length === 2), { intervalMs: 1 });
        yield* driver.effects.stop;
      }),
    );
  });

  it("stop interrupts a sleeping fiber and start works again", async () => {
    const store = new MemoryTimerStore();
    const fired: string[] = [];
    const driver = createLocalTimerDriver({
      store,
      runStore,
      handlers: handlersFor((t) => Effect.sync(() => void fired.push(t.timerId))),
    });
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* driver.effects.start;
        yield* settle;
        yield* driver.effects.stop;
        yield* Effect.promise(() => store.set(timer("a", 0)));
        yield* TestClock.adjust(120_000);
        yield* settle;
        expect(fired, "a stopped driver runs nothing").toEqual([]);
        yield* driver.effects.start;
        yield* waitForEffect(Effect.sync(() => fired.length === 1), { intervalMs: 1 });
        yield* driver.effects.stop;
        yield* driver.effects.stop;
      }),
    );
  });
});
