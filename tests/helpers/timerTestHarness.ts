import { Effect } from "effect";
import { runEffect } from "../../src/effect/runEffect.js";
import type { RunStore } from "../../src/runstore/port.js";
import { runStoreFromInstance } from "../../src/runstore/runStoreEffect.js";
import type { TimerHandler } from "../../src/timers/localTimerDriver.js";
import { noopTimerHandler } from "../../src/timers/hostTimers.js";
import type { TimerKind, TimerStore } from "../../src/timers/timerStore.js";
import { timerStoreFromInstance } from "../../src/timers/timerStoreEffect.js";

export type PartialHandlers = Partial<Record<TimerKind, TimerHandler>>;

/**
 * Claims what is due at `nowIso` and runs each handler once, like one pass of the
 * local driver but without a background fiber, so a test controls time exactly.
 * Repeats while claims keep coming (a handler may make more timers due).
 */
export async function runDueTimers(input: {
  timers: TimerStore;
  runStore: RunStore;
  handlers: PartialHandlers;
  nowIso: string;
}): Promise<string[]> {
  const ran: string[] = [];
  for (let pass = 0; pass < 10; pass += 1) {
    const claimed = await input.timers.claimDue({ now: input.nowIso, limit: 25, leaseMs: 60_000 });
    if (claimed.length === 0) return ran;
    for (const timer of claimed) {
      const handler = input.handlers[timer.kind] ?? noopTimerHandler;
      await runEffect(
        Effect.suspend(() => handler(timer)).pipe(
          Effect.provide(runStoreFromInstance(input.runStore)),
          Effect.provide(timerStoreFromInstance(input.timers)),
        ),
      );
      await input.timers.complete(timer.owner, timer.timerId, timer.claimToken);
      ran.push(timer.timerId);
    }
  }
  return ran;
}
