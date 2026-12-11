import type { Server } from "node:http";
import { Effect, type ManagedRuntime } from "effect";
import { runEffect, runEffectOn } from "../effect/runEffect.js";
import {
  logger as rootLogger,
  type Logger,
} from "../logging/logger.js";
import type { RunStore } from "../runstore/port.js";
import {
  RunStoreService,
  runStoreFromInstance,
} from "../runstore/runStoreEffect.js";
import type { RunManager } from "../runtime/runManager.js";


export interface DrainableHost {
  stopAcceptingWork(): void;
  drainActiveStages(opts: { deadlineMs: number; isEscalated?: () => boolean }): Promise<{ forced: boolean }>;
  closeStore(): Promise<void>;
  abortWaits?(): void;
  drainEvals?(opts: { timeoutMs: number }): Promise<{ forced: boolean }>;
  closeMcp?(): Promise<void>;
  /** Stops the durable timer driver so no timer fires while the Host drains or after the store closes. */
  stopTimers?(): Promise<void>;
}

export type DrainableHostHooks = {
  abortWaits?: () => void;
  drainEvals?: (timeoutMs: number) => Promise<{ forced: boolean }>;
  closeMcp?: () => Promise<void>;
  stopTimers?: () => Promise<void>;
};

export function makeDrainableHost(
  manager: RunManager,
  store: RunStore,
  runtime?: ManagedRuntime.ManagedRuntime<RunStoreService, never>,
  hooks: DrainableHostHooks = {},
): DrainableHost {
  const closeStore = Effect.gen(function* () {
    const runStore = yield* RunStoreService;
    yield* runStore.close();
  });
  return {
    ...(hooks.abortWaits ? { abortWaits: hooks.abortWaits } : {}),
    ...(hooks.drainEvals ? { drainEvals: (opts: { timeoutMs: number }) => hooks.drainEvals!(opts.timeoutMs) } : {}),
    ...(hooks.closeMcp ? { closeMcp: hooks.closeMcp } : {}),
    ...(hooks.stopTimers ? { stopTimers: hooks.stopTimers } : {}),
    stopAcceptingWork: () => manager.stopAcceptingWork(),
    drainActiveStages: (opts) => manager.drainActiveStages(opts),
    closeStore: () =>
      runtime !== undefined
        ? runEffectOn(runtime, closeStore)
        : runEffect(closeStore.pipe(Effect.provide(runStoreFromInstance(store)))),
  };
}

const noopDrainableHost: DrainableHost = {
  stopAcceptingWork: () => {},
  drainActiveStages: async () => ({ forced: false }),
  closeStore: async () => {},
};

export function makeDrainableHostFromOptional(
  manager: RunManager | undefined,
  store: RunStore | undefined,
  runtime?: ManagedRuntime.ManagedRuntime<RunStoreService, never>,
  hooks?: DrainableHostHooks,
): DrainableHost {
  if (manager !== undefined && store !== undefined) {
    return makeDrainableHost(manager, store, runtime, hooks);
  }
  return noopDrainableHost;
}

export const SHUTDOWN_GRACE_MS_ENV = "STAGEFLOW_SHUTDOWN_GRACE_MS";
export const DEFAULT_SHUTDOWN_GRACE_MS = 8000;
export const CHECKPOINT_RESERVE_MS = 2000;
export const ESCALATION_CHECKPOINT_MS = 1000;

export const HOST_EXIT = {
  CLEAN: 0,
  CRASH: 1,
  RESERVED: 2,
  BAD_CONFIG: 3,
  STORE_NEWER: 4,
  FORCED: 5,
  ESCALATED: 6,
} as const;

export type HostExitCode =
  (typeof HOST_EXIT)[keyof typeof HOST_EXIT];

export type HostDrainResult = {
  exitCode: typeof HOST_EXIT.CLEAN | typeof HOST_EXIT.FORCED | typeof HOST_EXIT.ESCALATED;
  forced: boolean;
  escalated: boolean;
};

export type ShutdownControllerOptions = {
  server: Server;
  host: DrainableHost;
  graceMs?: number;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** When false, callers drive drain via `beginDrain()` (tests). Default true. */
  installSignals?: boolean;
  /**
   * Runs after active stages have drained and the exit code is fixed.
   * Must finish on its own; a throw does not change the exit code.
   */
  afterStageDrain?: () => Promise<void>;
  /** Runs after active stages and eval runs have drained, before the store closes. Must be bounded. */
  beforeStoreClose?: () => Promise<void>;
};

export function parseShutdownGraceMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[SHUTDOWN_GRACE_MS_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return DEFAULT_SHUTDOWN_GRACE_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_SHUTDOWN_GRACE_MS;
  }
  return Math.floor(parsed);
}

export function workerBudgetMs(graceMs: number): number {
  return Math.max(0, graceMs - CHECKPOINT_RESERVE_MS);
}

const ignoreSignal = (): void => {};

export class ShutdownController {
  private readonly server: Server;
  private readonly host: DrainableHost;
  private readonly graceMs: number;
  private readonly log: Logger;
  private readonly installSignals: boolean;
  private readonly afterStageDrain: (() => Promise<void>) | undefined;
  private readonly beforeStoreClose: (() => Promise<void>) | undefined;
  private draining = false;
  private drainPromise: Promise<HostDrainResult> | undefined;
  private escalated = false;
  private readonly escalateWaiters = new Set<() => void>();
  private installed = false;
  private ignoring = false;
  private drainStarted:
    | { resolve: (result: Promise<HostDrainResult>) => void; promise: Promise<Promise<HostDrainResult>> }
    | undefined;

  constructor(options: ShutdownControllerOptions) {
    this.server = options.server;
    this.host = options.host;
    this.graceMs =
      options.graceMs ?? parseShutdownGraceMs(options.env ?? process.env);
    this.log =
      options.logger ?? rootLogger.child({ component: "shutdown" });
    this.installSignals = options.installSignals !== false;
    this.afterStageDrain = options.afterStageDrain;
    this.beforeStoreClose = options.beforeStoreClose;
  }

  /** True from the start of drain until after `afterStageDrain` settles. */
  isDraining(): boolean {
    return this.draining;
  }

  install(): void {
    if (!this.installSignals || this.installed) return;
    this.installed = true;
    process.on("SIGTERM", this.onSignal);
    process.on("SIGINT", this.onSignal);
  }

  uninstall(): void {
    if (this.ignoring) {
      this.ignoring = false;
      process.off("SIGTERM", ignoreSignal);
      process.off("SIGINT", ignoreSignal);
    }
    if (!this.installed || this.drainPromise !== undefined) return;
    this.installed = false;
    process.off("SIGTERM", this.onSignal);
    process.off("SIGINT", this.onSignal);
  }

  private retireSignals(): void {
    if (!this.installed) return;
    this.installed = false;
    this.ignoring = true;
    process.off("SIGTERM", this.onSignal);
    process.off("SIGINT", this.onSignal);
    process.on("SIGTERM", ignoreSignal);
    process.on("SIGINT", ignoreSignal);
  }

  /** Deliver a SIGTERM/SIGINT-equivalent (tests and supervisors). */
  notifySignal(): void {
    this.onSignal();
  }

  whenDrained(): Promise<HostDrainResult> {
    if (this.drainPromise !== undefined) {
      return this.drainPromise;
    }
    if (this.drainStarted === undefined) {
      let resolve!: (result: Promise<HostDrainResult>) => void;
      const promise = new Promise<Promise<HostDrainResult>>((r) => {
        resolve = r;
      });
      this.drainStarted = { resolve, promise };
    }
    return this.drainStarted.promise.then((p) => p);
  }

  beginDrain(): Promise<HostDrainResult> {
    if (this.drainPromise !== undefined) {
      return this.drainPromise;
    }
    this.drainPromise = this.runDrain();
    if (this.drainStarted === undefined) {
      let resolve!: (result: Promise<HostDrainResult>) => void;
      const promise = new Promise<Promise<HostDrainResult>>((r) => {
        resolve = r;
      });
      this.drainStarted = { resolve, promise };
    }
    this.drainStarted.resolve(this.drainPromise);
    return this.drainPromise;
  }

  private readonly onSignal = (): void => {
    if (this.drainPromise === undefined) {
      this.log.info("host.shutdown.signal", "shutdown signal received", {
        grace_ms: this.graceMs,
      });
      void this.beginDrain();
      return;
    }
    if (this.escalated) return;
    this.escalated = true;
    this.log.warn(
      "host.shutdown.escalated",
      "second shutdown signal; escalating",
      { grace_ms: this.graceMs },
    );
    for (const wake of this.escalateWaiters) {
      wake();
    }
    this.escalateWaiters.clear();
  };

  private waitUntil(deadlineMs: number, settled?: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearInterval(timer);
        this.escalateWaiters.delete(finish);
        resolve();
      };
      const timer = setInterval(() => {
        if (this.escalated || Date.now() >= deadlineMs) {
          finish();
        }
      }, 25);
      this.escalateWaiters.add(finish);
      settled?.then(finish, finish);
      if (this.escalated || Date.now() >= deadlineMs) {
        finish();
      }
    });
  }

  private async runBounded(phase: string, work: () => Promise<void>, deadlineMs: number): Promise<void> {
    let done = false;
    const settled = Promise.resolve()
      .then(work)
      .then(
        () => {
          done = true;
        },
        () => {
          done = true;
        },
      );
    await this.waitUntil(deadlineMs, settled);
    if (!done) {
      this.log.warn("host.shutdown.phase_timeout", "shutdown phase did not finish before the deadline", {
        phase,
      });
    }
  }

  private runDrain(): Promise<HostDrainResult> {
    return runEffect(this.drainEffect());
  }

  private drainEffect(): Effect.Effect<HostDrainResult, unknown> {
    const self = this;
    return Effect.scoped(
      Effect.gen(function* () {
        self.draining = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            self.draining = false;
          }),
        );

        const startedAt = Date.now();
        const hardDeadline = startedAt + self.graceMs;
        const workerDeadline = startedAt + workerBudgetMs(self.graceMs);

        self.log.info("host.shutdown.drain_start", "beginning host drain", {
          grace_ms: self.graceMs,
          worker_budget_ms: workerBudgetMs(self.graceMs),
        });

        const phaseLog = (phase: string, since: number) => {
          self.log.info("host.shutdown.phase", "shutdown phase complete", {
            phase,
            duration_ms: Date.now() - since,
          });
        };

        const abortStartedAt = Date.now();
        yield* Effect.sync(() => {
          try {
            self.host.abortWaits?.();
          } catch {
            // best effort
          }
        });
        if (self.host.abortWaits !== undefined) {
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
          phaseLog("abort_waits", abortStartedAt);
        }

        yield* Effect.sync(() => self.host.stopAcceptingWork());

        const stopTimers = self.host.stopTimers;
        if (stopTimers !== undefined) {
          yield* Effect.promise(() =>
            self.runBounded("timers_stop", () => stopTimers.call(self.host), hardDeadline),
          );
        }

        yield* Effect.sync(() => {
          try {
            self.server.closeIdleConnections();
          } catch {
            // older Node or already closing
          }
        });

        const serverClosed = yield* Effect.sync(
          () =>
            new Promise<void>((resolve) => {
              self.server.close(() => resolve());
            }),
        );

        const stageStartedAt = Date.now();
        const stageResult = yield* Effect.tryPromise({
          try: () =>
            self.host.drainActiveStages({
              deadlineMs: workerDeadline,
              isEscalated: () => self.escalated,
            }),
          catch: (cause) => cause,
        });

        phaseLog("stage_drain", stageStartedAt);

        const evalStartedAt = Date.now();
        const evalsForced = yield* Effect.tryPromise({
          try: async () => {
            const drainEvals = self.host.drainEvals;
            if (drainEvals === undefined) return false;
            const remaining = Math.max(0, workerDeadline - Date.now());
            const outcome = await drainEvals.call(self.host, { timeoutMs: remaining });
            return outcome.forced;
          },
          catch: (cause) => cause,
        }).pipe(Effect.catch(() => Effect.succeed(true)));

        phaseLog("eval_drain", evalStartedAt);

        const beforeStoreClose = self.beforeStoreClose;
        if (beforeStoreClose !== undefined) {
          const flushStartedAt = Date.now();
          yield* Effect.promise(() => self.runBounded("telemetry_flush", beforeStoreClose, hardDeadline));
          phaseLog("telemetry_flush", flushStartedAt);
        }

        const closeMcp = self.host.closeMcp;
        if (closeMcp !== undefined) {
          const mcpStartedAt = Date.now();
          yield* Effect.promise(() => self.runBounded("mcp_close", () => closeMcp.call(self.host), hardDeadline));
          phaseLog("mcp_close", mcpStartedAt);
        }

        const checkpointDeadline = self.escalated
          ? Date.now() + ESCALATION_CHECKPOINT_MS
          : hardDeadline;

        const storeStartedAt = Date.now();
        const storeCloseFailed = yield* Effect.tryPromise({
          try: () => self.host.closeStore(),
          catch: (cause) => cause,
        }).pipe(
          Effect.as(false),
          Effect.catch((err) =>
            Effect.sync(() => {
              self.log.error(
                "host.shutdown.store_close_failed",
                err instanceof Error ? err.message : String(err),
              );
              return true;
            }),
          ),
        );

        phaseLog("store_close", storeStartedAt);

        yield* Effect.promise(() =>
          Promise.race([serverClosed, self.waitUntil(checkpointDeadline)]),
        );

        yield* Effect.sync(() => {
          try {
            self.server.closeAllConnections();
          } catch {
            // ignore
          }
        });

        yield* Effect.promise(() =>
          Promise.race([serverClosed, self.waitUntil(Date.now() + 100)]),
        );

        self.retireSignals();

        const forced = stageResult.forced || evalsForced || storeCloseFailed;
        const exitCode = self.escalated
          ? HOST_EXIT.ESCALATED
          : forced
            ? HOST_EXIT.FORCED
            : HOST_EXIT.CLEAN;

        self.log.info("host.shutdown.drain_complete", "host drain complete", {
          exit_code: exitCode,
          forced,
          escalated: self.escalated,
          elapsed_ms: Date.now() - startedAt,
        });

        const afterStageDrain = self.afterStageDrain;
        if (afterStageDrain !== undefined) {
          yield* Effect.tryPromise({
            try: () => afterStageDrain(),
            catch: (cause) => cause,
          }).pipe(Effect.ignore);
        }

        return {
          exitCode,
          forced,
          escalated: self.escalated,
        };
      }),
    );
  }
}

export function installShutdownController(
  options: ShutdownControllerOptions,
): ShutdownController {
  const controller = new ShutdownController(options);
  controller.install();
  return controller;
}
