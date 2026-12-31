import { Cron } from "croner";
import { Clock, Effect } from "effect";
import type { AgentSchedule } from "../config/loadAgent.js";
import { runEffect } from "../effect/runEffect.js";
import { runWithoutAccess } from "../owner/access.js";
import { runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStoreService } from "../runstore/runStoreEffect.js";
import type { TimerRecord, TimerStore } from "../timers/timerStore.js";
import { TimerStoreService } from "../timers/timerStoreEffect.js";
import { agentRootKey, type AgentRoot, type AgentRootsSource } from "./projectRoot.js";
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
  /** Whose agent it is. The fire callback runs in this owner's scope. */
  owner: OwnerScope;
  /** The project root the agent lives in. */
  projectRoot: string;
};

type AgentSchedulePayload = { projectRoot: string; agentId: string };

export function agentScheduleTimerId(projectRoot: string, agentId: string): string {
  return `agent.schedule:${projectRoot}:${agentId}`;
}

export function agentScheduleReconcileTimerId(projectRoot: string): string {
  return `trigger.reconcile:agent_schedule:${projectRoot}`;
}

/** The Host owner's timer that re-reads the agent root list, whether or not any root is served yet. */
export const AGENT_SCHEDULE_ROOTS_TIMER_ID = "trigger.reconcile:agent_schedule_roots";

export type AgentScheduleSourceOptions = {
  service: AgentService;
  projectRoot: string;
  /** `STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS`: how often schedules are re-read. `0` disables the source. */
  intervalMs?: number;
  /** Where the source keeps its timers. */
  timers: TimerStore;
  owner: OwnerScope;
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
    this.owner = options.owner;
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

  /** Runs agent service work in this source's owner scope: a timer fire has no request owner. */
  private scoped<T>(work: () => Promise<T>): Promise<T> {
    return runWithoutAccess(() => runWithOwner(this.owner, work));
  }

  private scheduledAgents(): Promise<Array<{ agentId: string; schedule: AgentSchedule }>> {
    return this.scoped(() => this.service.scheduledAgents(this.projectRoot));
  }

  private nextRun(agentId: string): Promise<string | undefined> {
    return this.scoped(() => this.service.schedules.nextRun(this.projectRoot, agentId));
  }

  private setNextRun(agentId: string, at: Date): Promise<void> {
    return this.scoped(() => this.service.schedules.setNextRun(this.projectRoot, agentId, at.toISOString()));
  }

  private event(agentId: string, schedule: AgentSchedule): AgentScheduleFireEvent {
    return { agentId, message: schedule.message ?? "Scheduled check-in.", owner: this.owner, projectRoot: this.projectRoot };
  }

  private get reconcileTimerId(): string {
    return agentScheduleReconcileTimerId(this.projectRoot);
  }

  async start(onFire: (event: AgentScheduleFireEvent) => Promise<void>): Promise<void> {
    this.onFire = onFire;
    if (this.intervalMs <= 0) {
      await this.timers.cancel(this.owner, this.reconcileTimerId);
      for (const candidate of await this.scheduledAgents().catch(() => [])) {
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

  /** Stop, and cancel this root's reconcile timer and the agent timers it set: the root is no longer served. */
  async retire(): Promise<void> {
    const timerIds = [this.reconcileTimerId, ...this.known];
    await this.stop();
    for (const timerId of timerIds) await this.timers.cancel(this.owner, timerId);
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
      const candidates = yield* Effect.tryPromise(() => source.scheduledAgents());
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
        const stored = yield* Effect.promise(() => source.nextRun(candidate.agentId));
        let dueAt: Date | null;
        if (stored === undefined || Number.isNaN(Date.parse(stored))) {
          dueAt = following;
          if (following) yield* Effect.promise(() => source.setNextRun(candidate.agentId, following));
        } else if (Date.parse(stored) > now.getTime() && following && following.getTime() < Date.parse(stored)) {
          // A schedule edited to fire sooner must not wait out the old next run.
          dueAt = following;
          yield* Effect.promise(() => source.setNextRun(candidate.agentId, following));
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
      const candidates = yield* Effect.tryPromise(() => source.scheduledAgents()).pipe(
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
      if (following) yield* Effect.promise(() => source.setNextRun(agentId, following));
      if (source.running.has(agentId)) {
        source.logError(`scheduled turn skipped for agent "${agentId}": previous turn still running`);
        return;
      }
      source.running.add(agentId);
      void Promise.resolve()
        .then(() => source.scoped(() => onFire(source.event(agentId, candidate.schedule))))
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
    for (const candidate of await this.scheduledAgents()) {
      const stored = await this.nextRun(candidate.agentId);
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
    for (const candidate of await this.scheduledAgents()) {
      let following: Date | null;
      try {
        following = computeNextRunAt(candidate.schedule, now);
      } catch (err) {
        this.logError(
          `invalid schedule for agent "${candidate.agentId}": ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const stored = await this.nextRun(candidate.agentId);
      if (stored === undefined) {
        if (following) await this.setNextRun(candidate.agentId, following);
        continue;
      }
      if (Date.parse(stored) > now.getTime()) {
        // A schedule edited to fire sooner must not wait out the old next run.
        if (following && following.getTime() < Date.parse(stored)) {
          await this.setNextRun(candidate.agentId, following);
        }
        continue;
      }
      try {
        await this.scoped(() => onFire(this.event(candidate.agentId, candidate.schedule)));
      } catch (err) {
        this.logError(
          `scheduled turn failed for agent "${candidate.agentId}": ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (following) await this.setNextRun(candidate.agentId, following);
      }
    }
  }
}

export type AgentScheduleSetOptions = Omit<AgentScheduleSourceOptions, "projectRoot"> & {
  /** The (owner, project root) pairs whose agents are scheduled. Read at start and again on every tick. */
  roots: AgentRootsSource;
};

/**
 * Agent schedules for every agent root a Host serves: one `AgentScheduleSource` per (owner, project root), each with
 * its own reconcile timer (`trigger.reconcile:agent_schedule:<root>` in that owner's scope) and agent timers. Timer
 * handlers route by the timer's owner and `payload.projectRoot`. A separate timer in the Host owner's scope
 * (`AGENT_SCHEDULE_ROOTS_TIMER_ID`, `owner` in the options) re-reads the root list once per tick interval, so roots
 * listed after start are picked up even when none was served before, and removed ones are retired.
 */
export class AgentScheduleSet {
  private readonly options: AgentScheduleSetOptions;
  private readonly intervalMs: number;
  private readonly now: () => Date;
  private readonly logError: (message: string) => void;
  private readonly sources = new Map<string, AgentScheduleSource>();
  private onFire: ((event: AgentScheduleFireEvent) => Promise<void>) | undefined;
  private refreshing: Promise<void> | undefined;
  /** Bumped when the set of sources changes, so a cached next fire is recomputed. */
  private generation = 0;
  private nextFire: { at: number; generation: number; changes: number; value: Promise<string | null> } | undefined;

  constructor(options: AgentScheduleSetOptions) {
    this.options = options;
    this.intervalMs = options.intervalMs ?? DEFAULT_AGENT_SCHEDULE_TICK_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
    this.logError = options.logError ?? ((message: string) => console.error(message));
  }

  async start(onFire: (event: AgentScheduleFireEvent) => Promise<void>): Promise<void> {
    this.onFire = onFire;
    if (this.intervalMs <= 0) {
      await this.options.timers.cancel(this.options.owner, AGENT_SCHEDULE_ROOTS_TIMER_ID);
      await this.refresh();
      return;
    }
    await this.refresh();
    await this.options.timers.set(this.rootsTimer());
    this.options.poke?.();
  }

  private rootsTimer(): TimerRecord {
    return {
      owner: this.options.owner,
      timerId: AGENT_SCHEDULE_ROOTS_TIMER_ID,
      kind: "trigger.reconcile",
      dueAt: new Date(this.now().getTime() + this.intervalMs).toISOString(),
      payload: { source: "agent_schedule", roots: true },
    };
  }

  async stop(): Promise<void> {
    this.onFire = undefined;
    for (const source of this.sources.values()) await source.stop();
  }

  /** Read the root list again; start a source for each new root and retire the sources of roots no longer listed. */
  refresh(): Promise<void> {
    return (this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined;
    }));
  }

  private async doRefresh(): Promise<void> {
    let roots: AgentRoot[];
    try {
      roots = await this.options.roots();
    } catch (err) {
      // Keep serving the roots already known rather than drop every schedule on one failed read.
      this.logError(`agent schedule roots could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const wanted = new Map<string, AgentRoot>();
    for (const root of roots) {
      const key = agentRootKey(root);
      if (!wanted.has(key)) wanted.set(key, root);
    }
    for (const [key, source] of [...this.sources]) {
      if (wanted.has(key)) continue;
      this.sources.delete(key);
      this.generation += 1;
      await source.retire().catch((err: unknown) => {
        this.logError(`agent schedule root could not be retired: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    const onFire = this.onFire;
    if (onFire === undefined) return;
    for (const [key, root] of wanted) {
      if (this.sources.has(key)) continue;
      const source = new AgentScheduleSource({ ...this.options, owner: root.owner, projectRoot: root.projectRoot });
      this.sources.set(key, source);
      this.generation += 1;
      try {
        await source.start(onFire);
      } catch (err) {
        // Forget it, so the next tick starts that root again.
        this.sources.delete(key);
        this.logError(`agent schedule start failed for a root: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private sourceFor(timer: TimerRecord): AgentScheduleSource | undefined {
    const projectRoot = (timer.payload as { projectRoot?: unknown } | null)?.projectRoot;
    if (typeof projectRoot !== "string") return undefined;
    return this.sources.get(agentRootKey({ owner: timer.owner, projectRoot }));
  }

  /**
   * `trigger.reconcile` handler. The root list timer re-arms itself and reads the list again; a root's timer
   * reconciles that root.
   */
  reconcile(timer: TimerRecord): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const set = this;
    return Effect.gen(function* () {
      if (set.onFire === undefined || set.intervalMs <= 0) return;
      if ((timer.payload as { roots?: unknown } | null)?.roots === true) {
        if (timer.owner.id !== set.options.owner.id) return;
        const timers = yield* TimerStoreService;
        yield* timers.set(set.rootsTimer());
        yield* Effect.promise(() => set.refresh());
        return;
      }
      // A root no longer served is not re-armed: its reconcile timer ends here.
      const source = set.sourceFor(timer);
      if (source !== undefined) yield* source.reconcile();
    });
  }

  /** `agent.schedule` handler: fire the agent of the timer's owner and root. */
  fire(timer: TimerRecord): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    return this.sourceFor(timer)?.fire(timer) ?? Effect.void;
  }

  /**
   * The earliest next fire across every root, or null when none would fire. Each root reads its agents, so the answer
   * is kept for one tick interval, and computed again sooner when the roots change or the Host saves a definition.
   */
  nextFireAt(): Promise<string | null> {
    const now = this.now().getTime();
    const changes = this.options.service.definitionChangeCount();
    const cached = this.nextFire;
    if (cached && now - cached.at < this.intervalMs && cached.generation === this.generation && cached.changes === changes) {
      return cached.value;
    }
    const value = this.computeNextFireAt();
    this.nextFire = { at: now, generation: this.generation, changes, value };
    // A failed read is not kept: the next probe asks again.
    value.catch(() => {
      if (this.nextFire?.value === value) this.nextFire = undefined;
    });
    return value;
  }

  private async computeNextFireAt(): Promise<string | null> {
    let earliest: string | null = null;
    for (const next of await Promise.all([...this.sources.values()].map((source) => source.nextFireAt()))) {
      if (next !== null && (earliest === null || Date.parse(next) < Date.parse(earliest))) earliest = next;
    }
    return earliest;
  }
}
