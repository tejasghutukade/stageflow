import { Effect } from "effect";
import type { TimerHandler } from "./localTimerDriver.js";
import type { TimerStore } from "./timerStore.js";

/**
 * What the Host shares with code that registers timer handlers after the timer
 * driver started (the agent schedule source lives with the HTTP routes).
 */
export type HostTimers = {
  store: TimerStore;
  /** Wake the driver early after writing a timer. */
  poke(): void;
  /** Handlers the agent schedule source installs; until then its timers are dropped. */
  agentSchedule: { reconcile?: TimerHandler; fire?: TimerHandler };
};

export const noopTimerHandler: TimerHandler = () => Effect.void;
