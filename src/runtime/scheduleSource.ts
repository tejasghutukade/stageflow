import { Cron } from "croner";
import { Clock, Effect } from "effect";
import {
  type CatalogTriggerMatch,
  readTriggerStoreRecord,
  triggerStoreId,
} from "../config/triggerCatalog.js";
import { runEffect } from "../effect/runEffect.js";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { TimerRecord, TimerStore } from "../timers/timerStore.js";
import { TimerStoreService, timerStoreFromInstance } from "../timers/timerStoreEffect.js";
import type { TriggerSchedule } from "../types/trigger.js";
import { ownedTriggerMatches, type OwnsTriggerRoot, type TriggerFireEvent, type TriggerSourcePort } from "./triggerPort.js";

export const DEFAULT_TRIGGER_TICK_INTERVAL_MS = 30_000;

/** Parse `STAGEFLOW_TRIGGER_TICK_INTERVAL_MS`; default 30s; `0` disables. */
export function triggerTickIntervalMsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STAGEFLOW_TRIGGER_TICK_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TRIGGER_TICK_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_TRIGGER_TICK_INTERVAL_MS;
  return parsed;
}

export function computeNextRunAt(schedule: TriggerSchedule, from: Date): Date | null {
  const job = new Cron(
    schedule.cron,
    schedule.timezone !== undefined ? { timezone: schedule.timezone } : {},
  );
  return job.nextRun(from);
}

/** Timer id of the recurring catalog scan for schedule triggers. */
export const SCHEDULE_RECONCILE_TIMER_ID = "trigger.reconcile:schedule";

export function scheduleTimerId(storeId: string): string {
  return `trigger.schedule:${storeId}`;
}

type SchedulePayload = { project_root: string; triggerId: string };

export type ScheduleSourceOptions = {
  store: RunStore;
  cwd?: string;
  /** `STAGEFLOW_TRIGGER_TICK_INTERVAL_MS`: how often the catalog is re-scanned. `0` disables the source. */
  intervalMs?: number;
  /** Where the source keeps its timers. */
  timers: TimerStore;
  owner: OwnerScope;
  /** Leaves out roots that are not this source's owner's: their triggers fire for their own owner, or for nobody. */
  ownsRoot?: OwnsTriggerRoot;
  /** Wake the timer driver after `start` writes the first reconcile timer. */
  poke?: () => void;
  /** Overrides the Effect clock for `tick()`; the timer handlers always use the Effect clock unless this is set. */
  now?: () => Date;
  logError?: (message: string) => void;
};

/**
 * `TriggerSourcePort` adapter for `schedule`-kind triggers, run on durable
 * timers. A recurring `trigger.reconcile` timer re-scans the catalog, seeds
 * `next_run_at` for new triggers (without firing), and keeps one
 * `trigger.schedule:<storeId>` timer per enabled schedule trigger. Firing one
 * always recomputes the next time from *now*, never from the stale
 * `next_run_at`, so a restart never backfills more than one missed occurrence.
 */
export class ScheduleSource implements TriggerSourcePort {
  private readonly store: RunStore;
  private readonly cwd: string;
  private readonly intervalMs: number;
  private readonly timers: TimerStore;
  private readonly owner: OwnerScope;
  private readonly ownsRoot: OwnsTriggerRoot | undefined;
  private readonly poke: () => void;
  private readonly nowOverride: (() => Date) | undefined;
  private readonly logError: (message: string) => void;
  private onFire: ((event: TriggerFireEvent) => Promise<void>) | undefined;
  /** Timer ids this process has set, so a trigger that left the catalog gets cancelled. */
  private readonly known = new Set<string>();

  constructor(options: ScheduleSourceOptions) {
    this.store = options.store;
    this.cwd = options.cwd ?? process.cwd();
    this.intervalMs = options.intervalMs ?? DEFAULT_TRIGGER_TICK_INTERVAL_MS;
    this.timers = options.timers;
    this.owner = options.owner;
    this.ownsRoot = options.ownsRoot;
    this.poke = options.poke ?? (() => {});
    this.nowOverride = options.now;
    this.logError =
      options.logError ??
      ((message: string) => {
        console.error(message);
      });
  }

  private get now(): Effect.Effect<Date> {
    const override = this.nowOverride;
    return override !== undefined
      ? Effect.sync(override)
      : Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms)));
  }

  async start(onFire: (event: TriggerFireEvent) => Promise<void>): Promise<void> {
    this.onFire = onFire;
    if (this.intervalMs <= 0) {
      await this.cancelAll();
      return;
    }
    await this.timers.set({
      owner: this.owner,
      timerId: SCHEDULE_RECONCILE_TIMER_ID,
      kind: "trigger.reconcile",
      dueAt: (await runEffect(this.now)).toISOString(),
      payload: { source: "schedule" },
    });
    this.poke();
  }

  async stop(): Promise<void> {
    this.onFire = undefined;
    this.known.clear();
  }

  /** Drop every timer this source owns, including ones left by an earlier run that the catalog still names. */
  private async cancelAll(): Promise<void> {
    await this.timers.cancel(this.owner, SCHEDULE_RECONCILE_TIMER_ID);
    let matches: CatalogTriggerMatch[] = [];
    try {
      matches = await this.scheduleMatches();
    } catch {
      return;
    }
    for (const match of matches) {
      await this.timers.cancel(this.owner, scheduleTimerId(triggerStoreId(match.project_root, match.definition.id)));
    }
  }

  private async scheduleMatches(): Promise<CatalogTriggerMatch[]> {
    const catalogTriggers = await ownedTriggerMatches({
      store: this.store,
      owner: this.owner,
      bootCwd: this.cwd,
      ownsRoot: this.ownsRoot,
    });
    return catalogTriggers.filter(
      (m) => m.definition.kind === "schedule" && m.definition.enabled && m.definition.schedule !== undefined,
    );
  }

  private timerFor(match: CatalogTriggerMatch, dueAt: Date): TimerRecord {
    const payload: SchedulePayload = { project_root: match.project_root, triggerId: match.definition.id };
    return {
      owner: this.owner,
      timerId: scheduleTimerId(triggerStoreId(match.project_root, match.definition.id)),
      kind: "trigger.schedule",
      dueAt: dueAt.toISOString(),
      payload,
    };
  }

  /**
   * Make sure the trigger has a store row and a `next_run_at`. A trigger seen for
   * the first time is seeded without firing. Returns when it is next due, or
   * undefined when its schedule is invalid or never fires again.
   */
  private seed(match: CatalogTriggerMatch, now: Date): Effect.Effect<Date | undefined, unknown, RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      const definition = match.definition;
      let next: Date | null;
      try {
        next = computeNextRunAt(definition.schedule!, now);
      } catch (err) {
        source.logError(
          `invalid schedule for trigger "${definition.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
        return undefined;
      }
      const runStore = yield* RunStoreService;
      const storeId = triggerStoreId(match.project_root, definition.id);
      yield* runStore.upsertTrigger(source.owner, { id: storeId, definitionRef: match.definition_ref, enabled: true });
      const record = yield* Effect.promise(() =>
        readTriggerStoreRecord(source.store, source.owner, match.project_root, definition.id),
      );
      if (record?.next_run_at) return new Date(record.next_run_at);
      if (next) yield* runStore.setTriggerNextRun(source.owner, storeId, next.toISOString());
      return next ?? undefined;
    });
  }

  /**
   * `trigger.reconcile` handler for the schedule source: re-arm itself, then make
   * the timers match the catalog (one per enabled schedule trigger, none for
   * triggers that were removed or disabled).
   */
  reconcile(): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      if (source.onFire === undefined || source.intervalMs <= 0) return;
      const timers = yield* TimerStoreService;
      const now = yield* source.now;
      yield* timers.set({
        owner: source.owner,
        timerId: SCHEDULE_RECONCILE_TIMER_ID,
        kind: "trigger.reconcile",
        dueAt: new Date(now.getTime() + source.intervalMs).toISOString(),
        payload: { source: "schedule" },
      });
      const matches = yield* Effect.tryPromise(() => source.scheduleMatches());
      const wanted = new Set<string>();
      for (const match of matches) {
        const dueAt = yield* source.seed(match, now);
        const timerId = scheduleTimerId(triggerStoreId(match.project_root, match.definition.id));
        if (dueAt === undefined) continue;
        wanted.add(timerId);
        yield* timers.set(source.timerFor(match, dueAt));
      }
      for (const timerId of source.known) {
        if (!wanted.has(timerId)) yield* timers.cancel(source.owner, timerId);
      }
      source.known.clear();
      for (const timerId of wanted) source.known.add(timerId);
    });
  }

  /** Find the catalog match a `trigger.schedule` timer is for, if it is still an enabled schedule trigger. */
  private matchFor(payload: SchedulePayload): Effect.Effect<CatalogTriggerMatch | undefined> {
    const source = this;
    return Effect.tryPromise(() => source.scheduleMatches()).pipe(
      Effect.map((matches) =>
        matches.find((m) => m.project_root === payload.project_root && m.definition.id === payload.triggerId),
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  }

  /**
   * `trigger.schedule` handler: re-arm for the next occurrence (from now), fire
   * the trigger, and record the next run for the console. A trigger that left the
   * catalog, or a stopped source, is not re-armed.
   */
  fire(timer: TimerRecord): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      const onFire = source.onFire;
      if (onFire === undefined || source.intervalMs <= 0) return;
      const payload = timer.payload as SchedulePayload;
      const match = yield* source.matchFor(payload);
      if (match === undefined) {
        source.known.delete(timer.timerId);
        return;
      }
      const timers = yield* TimerStoreService;
      const runStore = yield* RunStoreService;
      const now = yield* source.now;
      let next: Date | null = null;
      try {
        next = computeNextRunAt(match.definition.schedule!, now);
      } catch (err) {
        source.logError(
          `invalid schedule for trigger "${match.definition.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (next) yield* timers.set(source.timerFor(match, next));
      yield* Effect.promise(() =>
        onFire({ triggerId: match.definition.id, project_root: match.project_root, owner: source.owner }).catch((err: unknown) => {
          source.logError(
            `trigger schedule fire failed for "${match.definition.id}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }),
      );
      if (next) {
        yield* runStore.setTriggerNextRun(
          source.owner,
          triggerStoreId(match.project_root, match.definition.id),
          next.toISOString(),
        );
      }
    });
  }

  /**
   * One discovery + seed + fire pass without timers: seed `next_run_at`, fire
   * whatever is due, advance it. Public for tests and one-off catch-up.
   */
  async tick(onFire: (event: TriggerFireEvent) => Promise<void>): Promise<void> {
    const source = this;
    await runEffect(
      Effect.gen(function* () {
        const now = yield* source.now;
        const runStore = yield* RunStoreService;
        const matches = yield* Effect.tryPromise(() => source.scheduleMatches());
        for (const match of matches) {
          const record = yield* Effect.promise(() =>
            readTriggerStoreRecord(source.store, source.owner, match.project_root, match.definition.id),
          );
          const dueAt = yield* source.seed(match, now);
          if (dueAt === undefined || !record?.next_run_at) continue;
          if (dueAt.getTime() > now.getTime()) continue;
          yield* Effect.promise(() => onFire({ triggerId: match.definition.id, project_root: match.project_root, owner: source.owner }));
          const next = computeNextRunAt(match.definition.schedule!, now);
          if (next) {
            yield* runStore.setTriggerNextRun(
              source.owner,
              triggerStoreId(match.project_root, match.definition.id),
              next.toISOString(),
            );
          }
        }
      }).pipe(
        Effect.provide(runStoreFromInstance(this.store)),
        Effect.provide(timerStoreFromInstance(this.timers)),
      ),
    );
  }
}
