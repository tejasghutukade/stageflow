import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import path from "node:path";
import { BackupError, createBackup } from "../runstore/backup.js";
import type { RunStore } from "../runstore/port.js";
import {
  resumeHostWorkAfterUpdate,
  stopHostWork,
} from "../runtime/hostWorkGate.js";
import type { UpdateExecutor } from "./executor.js";
import {
  newUpdateId,
  pruneUpdateDirectories,
  isJournalInProgress,
  readLatestUpdateJournal,
  releaseUpdateLock,
  tryAcquireUpdateLock,
  updateDir,
  updateLockExists,
  viewsFromJournal,
  writeUpdateJournal,
  type UpdateApplyState,
  type UpdateJournal,
  type UpdateLastOutcome,
} from "./journal.js";
import { isInProgressUpdateJournal } from "./journalTerminal.js";
import type { UpdateLaunchSpec } from "./launchSpec.js";
import type { UpdatePreflightOutcome } from "./preflightTypes.js";
import type { UpdateStatus } from "./statusTypes.js";
import { UPDATE_DRAIN_POLL_MS } from "./constants.js";

export type UpdateDrain = {
  pause(): void;
  resume(): void;
  activeStageCount(): number;
};

export type UpdateApplyFailure = {
  status: 400 | 403 | 409 | 412 | 503;
  body: Record<string, unknown>;
};

export type UpdateApplyResult =
  | { status: 202; apply: UpdateApplyState }
  | UpdateApplyFailure;

export type UpdateCancelResult =
  | { status: 200; apply: null; lastOutcome: UpdateLastOutcome }
  | UpdateApplyFailure;

const sleepDefault = (ms: number): Promise<void> => runEffect(Effect.sleep(ms));

export class UpdateApplyController {
  private readonly homeDir: string;
  private readonly currentVersion: string;
  private readonly launch: UpdateLaunchSpec;
  private readonly executor: UpdateExecutor;
  private readonly drainDeadlineMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly hostUrl: () => string | null;
  private readonly globalPrefix: () => string | null;

  private drain: UpdateDrain | undefined;
  private store: RunStore | undefined;
  private journal: UpdateJournal | null = null;
  private cancelRequested = false;
  private running: Promise<void> | null = null;
  private admissionHeld = false;

  constructor(deps: {
    homeDir: string;
    currentVersion: string;
    launch: UpdateLaunchSpec;
    executor: UpdateExecutor;
    drainDeadlineMs: number;
    now: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    hostUrl?: () => string | null;
    globalPrefix?: () => string | null;
  }) {
    this.homeDir = deps.homeDir;
    this.currentVersion = deps.currentVersion;
    this.launch = {
      argv: [...deps.launch.argv],
      cwd: deps.launch.cwd,
      mode: deps.launch.mode,
    };
    this.executor = deps.executor;
    this.drainDeadlineMs = deps.drainDeadlineMs;
    this.now = deps.now;
    this.sleep = deps.sleep ?? sleepDefault;
    this.pollMs = deps.pollMs ?? UPDATE_DRAIN_POLL_MS;
    this.hostUrl = deps.hostUrl ?? (() => null);
    this.globalPrefix = deps.globalPrefix ?? (() => null);
  }

  configure(options: { drain: UpdateDrain; store: RunStore }): void {
    this.drain = options.drain;
    this.store = options.store;
  }

  isInProgress(): boolean {
    if (updateLockExists(this.homeDir)) return true;
    const journal = this.journal ?? readLatestUpdateJournal(this.homeDir);
    return journal !== null && isInProgressUpdateJournal(journal);
  }

  views(): { apply: UpdateApplyState | null; lastOutcome: UpdateLastOutcome | null } {
    const base = viewsFromJournal(this.journal ?? readLatestUpdateJournal(this.homeDir));
    if (base.apply?.step === "draining" && this.drain !== undefined) {
      return {
        ...base,
        apply: {
          ...base.apply,
          waitingOn: { activeStages: this.drain.activeStageCount() },
        },
      };
    }
    return base;
  }

  async apply(input: {
    body: unknown;
    status: UpdateStatus;
    preflight: (version: string) => Promise<UpdatePreflightOutcome>;
  }): Promise<UpdateApplyResult> {
    if (this.drain === undefined || this.store === undefined) {
      return { status: 503, body: { code: "update_unavailable" } };
    }
    const parsed = parseApplyBody(input.body);
    if (!parsed.ok) return { status: 400, body: { code: "update_version_mismatch" } };
    if (input.status.latest === null || parsed.version !== input.status.latest || parsed.confirm !== parsed.version) {
      return { status: 409, body: { code: "update_version_mismatch" } };
    }
    const nodeBlocked =
      input.status.capability.kind === "notify" && input.status.capability.reason === "node_engine_unsupported";
    if (input.status.capability.kind !== "auto" && !nodeBlocked) {
      return { status: 403, body: { code: "update_not_allowed" } };
    }
    if (this.isInProgress()) {
      return { status: 409, body: { code: "update_in_progress" } };
    }

    const preflight = await input.preflight(parsed.version);
    if (preflight.status === 409) {
      return { status: 409, body: { code: preflight.code } };
    }
    const blockers = preflight.body.blockers.filter(
      (item) => item.code !== "update_active_stages",
    );
    if (blockers.some((item) => item.code === "update_in_progress") && blockers.every((item) => item.code === "update_in_progress")) {
      return { status: 409, body: { code: "update_in_progress" } };
    }
    if (blockers.length > 0) {
      return {
        status: 412,
        body: {
          code: "update_preflight_failed",
          blockers,
          warnings: preflight.body.warnings,
        },
      };
    }
    if (this.isInProgress()) {
      return { status: 409, body: { code: "update_in_progress" } };
    }

    const updateId = newUpdateId();
    const startedAt = new Date(this.now()).toISOString();
    const locked = tryAcquireUpdateLock(this.homeDir, { updateId, pid: process.pid, startedAt });
    if (!locked) return { status: 409, body: { code: "update_in_progress" } };

    const method = input.status.installMethod;
    this.cancelRequested = false;
    this.journal = this.transition({
      updateId,
      fromVersion: this.currentVersion,
      toVersion: parsed.version,
      installMethod: method,
      step: "preparing",
      launch: this.launch,
      backupPath: null,
      globalPrefix: this.globalPrefix(),
      updaterPid: null,
      startedAt,
      updatedAt: startedAt,
      outcome: null,
    });
    this.holdAdmission();
    this.journal = this.transition({ ...this.journal, step: "draining" });
    pruneUpdateDirectories(this.homeDir, updateId);
    this.running = this.advance();
    const apply = this.views().apply;
    if (!apply) {
      return { status: 503, body: { code: "update_unavailable" } };
    }
    return { status: 202, apply };
  }

  async cancel(): Promise<UpdateCancelResult> {
    const current = this.journal ?? readLatestUpdateJournal(this.homeDir);
    if (current?.step !== "draining" || current.outcome !== null) {
      return { status: 409, body: { code: "update_in_progress" } };
    }
    this.cancelRequested = true;
    await this.running;
    const lastOutcome = this.views().lastOutcome;
    if (!lastOutcome) return { status: 409, body: { code: "update_in_progress" } };
    return { status: 200, apply: null, lastOutcome };
  }

  private async advance(): Promise<void> {
    const drain = this.drain;
    const store = this.store;
    const journal = this.journal;
    if (!drain || !store || !journal) return;
    try {
      const drained = await this.waitForDrain(drain);
      if (drained !== "idle") {
        this.finishCancelled(drained === "timeout" ? "update_drain_timeout" : null);
        return;
      }
      this.journal = this.transition({ ...journal, step: "backing_up", backupPath: null });
      const backupPath = path.join(updateDir(this.homeDir, journal.updateId), "backup.tar.gz");
      const backup = await createBackup({
        store,
        homeDir: this.homeDir,
        outPath: backupPath,
        noCredentials: true,
        noArtifacts: true,
        includeMigratedDatabases: true,
        now: () => new Date(this.now()),
      });
      const latest = this.journal ?? journal;
      const hostUrl = this.hostUrl();
      this.journal = this.transition({
        ...latest,
        step: "handing_off",
        backupPath: backup.path,
        globalPrefix: this.globalPrefix(),
        launch: {
          argv: [...latest.launch.argv],
          cwd: latest.launch.cwd,
          mode: latest.launch.mode,
          ...(hostUrl ? { hostUrl } : {}),
        },
      });
      await this.executor.handOff({
        updateId: journal.updateId,
        updateDir: updateDir(this.homeDir, journal.updateId),
        launch: {
          argv: [...this.launch.argv],
          cwd: this.launch.cwd,
          mode: this.launch.mode,
        },
      });
    } catch (err) {
      const code = err instanceof BackupError && err.code === "backup_insufficient_disk"
        ? "update_disk_low"
        : this.journal?.step === "handing_off"
          ? "update_start_failed"
          : "update_backup_failed";
      this.finishFailed(code);
    }
  }

  private async waitForDrain(drain: UpdateDrain): Promise<"idle" | "cancelled" | "timeout"> {
    const deadline = this.now() + this.drainDeadlineMs;
    for (;;) {
      if (this.cancelRequested) return "cancelled";
      if (drain.activeStageCount() === 0) return "idle";
      if (this.now() >= deadline) return "timeout";
      await this.sleep(this.pollMs);
    }
  }

  private holdAdmission(): void {
    stopHostWork("updating");
    this.drain?.pause();
    this.admissionHeld = true;
  }

  private releaseAdmission(): void {
    if (!this.admissionHeld) return;
    this.admissionHeld = false;
    this.drain?.resume();
    resumeHostWorkAfterUpdate();
  }

  private finishCancelled(code: string | null): void {
    const journal = this.journal;
    if (!journal) return;
    this.journal = this.transition({
      ...journal,
      step: "cancelled",
      outcome: { status: "cancelled", code, step: "draining" },
    });
    releaseUpdateLock(this.homeDir, journal.updateId);
    this.releaseAdmission();
  }

  private finishFailed(code: string): void {
    const journal = this.journal;
    if (!journal) return;
    this.journal = this.transition({
      ...journal,
      step: "failed",
      outcome: { status: "failed", code, step: journal.step },
    });
    releaseUpdateLock(this.homeDir, journal.updateId);
    this.releaseAdmission();
  }

  private transition(journal: UpdateJournal): UpdateJournal {
    const next: UpdateJournal = {
      ...journal,
      launch: {
        argv: [...journal.launch.argv],
        cwd: journal.launch.cwd,
        mode: journal.launch.mode,
        ...(journal.launch.hostUrl ? { hostUrl: journal.launch.hostUrl } : {}),
      },
      globalPrefix: journal.globalPrefix ?? null,
      updatedAt: new Date(this.now()).toISOString(),
    };
    writeUpdateJournal(this.homeDir, next);
    return next;
  }
}

function parseApplyBody(body: unknown): { ok: true; version: string; confirm: string } | { ok: false } {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false };
  const record = body as Record<string, unknown>;
  if (typeof record.version !== "string" || record.version.trim() === "") return { ok: false };
  if (typeof record.confirm !== "string" || record.confirm.trim() === "") return { ok: false };
  return { ok: true, version: record.version.trim(), confirm: record.confirm.trim() };
}
