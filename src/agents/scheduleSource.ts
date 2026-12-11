import { Cron } from "croner";
import { Clock, Effect } from "effect";
import type { AgentSchedule } from "../config/loadAgent.js";
import { runEffect } from "../effect/runEffect.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import type { RunStoreService } from "../runstore/runStoreEffect.js";
import type { TimerRecord, TimerStore } from "../timers/timerStore.js";
import { TimerStoreService } from "../timers/timerStoreEffect.js";
import type { AgentService } from "./service.js";

export const DEFAULT_AGENT_SCHEDULE_TICK_INTERVAL_MS = 30_000;

export function agentScheduleTickIntervalMsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_AGENT_SCHEDULE_TICK_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AGENT_SCHEDULE_TICK_INTERVAL_MS;
  return parsed;
}

function computeNextRunAt(schedule: AgentSchedule, from: Date): Date | null {
  const job = new Cron(
    schedule.cron,
    schedule.timezone !== undefined ? { timezone: schedule.timezone } : {},
  );
  return job.nextRun(from);
}

export type AgentScheduleFireEvent = {
  agentId: string;
  message: string;
};

type AgentSchedulePayload = { projectRoot: string; agentId: string };

export function agentScheduleTimerId(projectRoot: string, agentId: string): string {
  return `agent.schedule:${projectRoot}:${agentId}`;
}

export function agentScheduleReconcileTimerId(projectRoot: string): string {
  return `trigger.reconcile:agent_schedule:${projectRoot}`;
}

export type AgentScheduleSourceOptions = {
  service: AgentService;
  projectRoot: string;
  /** `STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS`: how often schedules are re-read. `0` disables the source. */
  intervalMs?: number;
  /** Where the source keeps its timers. */
  timers: TimerStore;
  owner?: OwnerScope;
  /** Wake the timer driver after `start` writes the first reconcile timer. */
  poke?: () => void;
  now?: () => Date;
  logError?: (message: string) => void;
};

/**
 * Runs agent schedules on durable timers: a recurring reconcile timer re-reads
 * the schedules and keeps one `agent.schedule:<projectRoot>:<agentId>` timer per
 * enabled schedule, at the next run stored through `service.schedules`.
 */
export class AgentScheduleSource {
  private readonly service: AgentService;
  private readonly projectRoot: string;
  private readonly intervalMs: number;
  private readonly nowOverride: (() => Date) | undefined;
  private readonly now: () => Date;
  private readonly logError: (message: string) => void;
  private readonly timers: TimerStore;
  private readonly owner: OwnerScope;
  private readonly poke: () => void;
  private onFire: ((event: AgentScheduleFireEvent) => Promise<void>) | undefined;
  /** Timer ids this process has set, so an agent whose schedule went away gets cancelled. */
  private readonly known = new Set<string>();
  /** Agents with a scheduled turn still in flight. */
  private readonly running = new Set<string>();

  constructor(options: AgentScheduleSourceOptions) {
    this.timers = options.timers;
    this.owner = options.owner ?? LOCAL_OWNER;
    this.poke = options.poke ?? (() => {});
    this.service = options.service;
    this.projectRoot = options.projectRoot;
    this.intervalMs = options.intervalMs ?? DEFAULT_AGENT_SCHEDULE_TICK_INTERVAL_MS;
    this.nowOverride = options.now;
    this.now = options.now ?? (() => new Date());
    this.logError =
      options.logError ??
      ((message: string) => {
        console.error(message);
      });
  }

  private get nowEffect(): Effect.Effect<Date> {
    const override = this.nowOverride;
    return override !== undefined
      ? Effect.sync(override)
      : Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms)));
  }

  private get reconcileTimerId(): string {
    return agentScheduleReconcileTimerId(this.projectRoot);
  }

  async start(onFire: (event: AgentScheduleFireEvent) => Promise<void>): Promise<void> {
    this.onFire = onFire;
    if (this.intervalMs <= 0) {
      await this.timers.cancel(this.owner, this.reconcileTimerId);
      for (const candidate of await this.service.scheduledAgents(this.projectRoot).catch(() => [])) {
        await this.timers.cancel(this.owner, agentScheduleTimerId(this.projectRoot, candidate.agentId));
      }
      return;
    }
    await this.timers.set(this.reconcileTimer(await runEffect(this.nowEffect)));
    this.poke();
  }

  async stop(): Promise<void> {
    this.onFire = undefined;
    this.known.clear();
  }

  private reconcileTimer(dueAt: Date): TimerRecord {
    return {
      owner: this.owner,
      timerId: this.reconcileTimerId,
      kind: "trigger.reconcile",
      dueAt: dueAt.toISOString(),
      payload: { source: "agent_schedule", projectRoot: this.projectRoot },
    };
  }

  private agentTimer(agentId: string, dueAt: Date): TimerRecord {
    const payload: AgentSchedulePayload = { projectRoot: this.projectRoot, agentId };
    return {
      owner: this.owner,
      timerId: agentScheduleTimerId(this.projectRoot, agentId),
      kind: "agent.schedule",
      dueAt: dueAt.toISOString(),
      payload,
    };
  }

  /**
   * `trigger.reconcile` handler for agent schedules: re-arm itself, then make the
   * timers match the enabled schedules. The stored next run (`service.schedules`)
   * stays the source of truth; a schedule edited to fire sooner moves it up.
   */
  reconcile(): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      if (source.onFire === undefined || source.intervalMs <= 0) return;
      const timers = yield* TimerStoreService;
      const now = yield* source.nowEffect;
      yield* timers.set(source.reconcileTimer(new Date(now.getTime() + source.intervalMs)));
      const candidates = yield* Effect.tryPromise(() => source.service.scheduledAgents(source.projectRoot));
      const wanted = new Set<string>();
      for (const candidate of candidates) {
        let following: Date | null;
        try {
          following = computeNextRunAt(candidate.schedule, now);
        } catch (err) {
          source.logError(
            `invalid schedule for agent "${candidate.agentId}": ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        const stored = yield* Effect.promise(() => source.service.schedules.nextRun(source.projectRoot, candidate.agentId));
        let dueAt: Date | null;
        if (stored === undefined || Number.isNaN(Date.parse(stored))) {
          dueAt = following;
          if (following) yield* Effect.promise(() => source.service.schedules.setNextRun(source.projectRoot, candidate.agentId, following.toISOString()));
        } else if (Date.parse(stored) > now.getTime() && following && following.getTime() < Date.parse(stored)) {
          // A schedule edited to fire sooner must not wait out the old next run.
          dueAt = following;
          yield* Effect.promise(() => source.service.schedules.setNextRun(source.projectRoot, candidate.agentId, following.toISOString()));
        } else {
          dueAt = new Date(stored);
        }
        if (dueAt === null) continue;
        wanted.add(agentScheduleTimerId(source.projectRoot, candidate.agentId));
        yield* timers.set(source.agentTimer(candidate.agentId, dueAt));
      }
      for (const timerId of source.known) {
        if (!wanted.has(timerId)) yield* timers.cancel(source.owner, timerId);
      }
      source.known.clear();
      for (const timerId of wanted) source.known.add(timerId);
    });
  }

  /**
   * `agent.schedule` handler: re-arm for the next occurrence (from now), run the
   * scheduled turn, and store the next run. An agent whose schedule went away, or
   * a stopped source, is not re-armed. A host that was down past a due time fires
   * once, not once per missed occurrence.
   */
  fire(timer: TimerRecord): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      const onFire = source.onFire;
      if (onFire === undefined || source.intervalMs <= 0) return;
      const { agentId } = timer.payload as AgentSchedulePayload;
      const candidates = yield* Effect.tryPromise(() => source.service.scheduledAgents(source.projectRoot)).pipe(
        Effect.catch(() => Effect.succeed([])),
      );
      const candidate = candidates.find((c) => c.agentId === agentId);
      if (candidate === undefined) {
        source.known.delete(timer.timerId);
        return;
      }
      const timers = yield* TimerStoreService;
      const now = yield* source.nowEffect;
      let following: Date | null = null;
      try {
        following = computeNextRunAt(candidate.schedule, now);
      } catch (err) {
        source.logError(
          `invalid schedule for agent "${agentId}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (following) yield* timers.set(source.agentTimer(agentId, following));
      // The turn runs detached: awaiting a whole model turn here would hold the driver's single
      // fiber and delay every schedule trigger and GitHub poll behind it. A turn still running
      // when the next occurrence is due is not started a second time.
      if (following) yield* Effect.promise(() => source.service.schedules.setNextRun(source.projectRoot, agentId, following.toISOString()));
      if (source.running.has(agentId)) {
        source.logError(`scheduled turn skipped for agent "${agentId}": previous turn still running`);
        return;
      }
      source.running.add(agentId);
      void Promise.resolve()
        .then(() => onFire({ agentId, message: candidate.schedule.message ?? "Scheduled check-in." }))
        .catch((err: unknown) => {
          source.logError(
            `scheduled turn failed for agent "${agentId}": ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          source.running.delete(agentId);
        });
    });
  }

  /**
   * When the next enabled agent schedule fires: the stored next run, or the computed one before the first tick
   * stored it. Null when no agent has a schedule, or when this source does not tick (nothing would fire).
   */
  async nextFireAt(): Promise<string | null> {
    if (this.intervalMs <= 0) return null;
    const now = this.now();
    let earliest: number | undefined;
    for (const candidate of await this.service.scheduledAgents(this.projectRoot)) {
      const stored = await this.service.schedules.nextRun(this.projectRoot, candidate.agentId);
      let at = stored === undefined ? NaN : Date.parse(stored);
      if (Number.isNaN(at)) {
        try {
          at = computeNextRunAt(candidate.schedule, now)?.getTime() ?? NaN;
        } catch {
          continue;
        }
      }
      if (!Number.isNaN(at) && (earliest === undefined || at < earliest)) earliest = at;
    }
    return earliest === undefined ? null : new Date(earliest).toISOString();
  }

  /**
   * Without timers: fire every enabled agent whose stored next run is due, then
   * store the following occurrence. Public for tests and one-off catch-up. A host that was down past a due time fires once,
   * not once per missed occurrence.
   */
  async tick(onFire: (event: AgentScheduleFireEvent) => Promise<void>): Promise<void> {
    const now = this.now();
    for (const candidate of await this.service.scheduledAgents(this.projectRoot)) {
      let following: Date | null;
      try {
        following = computeNextRunAt(candidate.schedule, now);
      } catch (err) {
        this.logError(
          `invalid schedule for agent "${candidate.agentId}": ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const stored = await this.service.schedules.nextRun(this.projectRoot, candidate.agentId);
      if (stored === undefined) {
        if (following) await this.service.schedules.setNextRun(this.projectRoot, candidate.agentId, following.toISOString());
        continue;
      }
      if (Date.parse(stored) > now.getTime()) {
        // A schedule edited to fire sooner must not wait out the old next run.
        if (following && following.getTime() < Date.parse(stored)) {
          await this.service.schedules.setNextRun(this.projectRoot, candidate.agentId, following.toISOString());
        }
        continue;
      }
      try {
        await onFire({
          agentId: candidate.agentId,
          message: candidate.schedule.message ?? "Scheduled check-in.",
        });
      } catch (err) {
        this.logError(
          `scheduled turn failed for agent "${candidate.agentId}": ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (following) await this.service.schedules.setNextRun(this.projectRoot, candidate.agentId, following.toISOString());
      }
    }
  }
}
