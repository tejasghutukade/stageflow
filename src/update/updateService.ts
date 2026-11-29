import path from "node:path";
import { PACKAGE_VERSION } from "../package-meta.js";
import { SETTINGS_FILE_NAME } from "../runtime/settingsFile.js";
import { writeUpdateCheckEnabled } from "./updateSettings.js";
import {
  UPDATE_CACHE_FILE,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_JITTER_MS,
  UPDATE_FIRST_CHECK_DELAY_MS,
  UPDATE_MANUAL_CHECK_COOLDOWN_MS,
  UPDATE_SKIP_FILE,
} from "./constants.js";
import { readUpdateCache, writeUpdateCache, updateCachePath } from "./cache.js";
import {
  clearSkippedVersion,
  readSkippedVersion,
  updateSkipPath,
  writeSkippedVersion,
} from "./skipStore.js";
import { resolveUpdateCheckPolicy } from "./checkPolicy.js";
import { checkReleasesFromRegistry } from "./releaseSource.js";
import type { UpdateStatus } from "./statusTypes.js";
import type { InstallDescriptor, UpdateCapability } from "./types.js";
import { pinUpdateCapability } from "./pinCommands.js";
import { probeInstallEnvironmentFromProcess } from "./liveInstallProbe.js";
import { runUpdatePreflight, type UpdatePreflightReaders, type UpdatePreflightSignals } from "./preflight.js";
import type { UpdatePreflightOutcome } from "./preflightTypes.js";
import { UpdateApplyController, type UpdateApplyResult, type UpdateCancelResult, type UpdateDrain } from "./apply.js";
import { reconcileInterruptedUpdateAtBoot } from "./interruptedAtBoot.js";
import { updateDrainDeadlineMs } from "./constants.js";
import { type UpdateExecutor } from "./executor.js";
import { ProductionUpdateExecutor } from "./productionExecutor.js";
import { captureProcessLaunchSpec, type UpdateLaunchSpec } from "./launchSpec.js";
import type { RunStore } from "../runstore/port.js";

export type UpdateServiceDeps = {
  homeDir: string;
  currentVersion?: string;
  runningNode?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  probe?: () => InstallDescriptor;
  telemetryCi?: string;
  cacheFileName?: string;
  skipSchedule?: boolean;
  launch?: UpdateLaunchSpec;
  executor?: UpdateExecutor;
  drainDeadlineMs?: number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  isPidAlive?: (pid: number | null) => boolean;
};

export class UpdateService {
  private readonly homeDir: string;
  private readonly currentVersion: string;
  private readonly runningNode: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly probe: () => InstallDescriptor;
  private readonly telemetryCi?: string;
  private readonly cachePath: string;
  private readonly skipPath: string;
  private readonly skipSchedule: boolean;

  private cached: UpdateStatus | null = null;
  private lastManualCheckMs = 0;
  private scheduleTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  private preflightSignals: UpdatePreflightSignals | undefined;
  private preflightReaders: UpdatePreflightReaders | undefined;
  private workshopTurnsInFlight: (() => number) | undefined;
  private readonly applyController: UpdateApplyController;
  private readonly executor: UpdateExecutor;
  private hostUrl: string | null = null;

  constructor(deps: UpdateServiceDeps) {
    this.homeDir = deps.homeDir;
    this.currentVersion = deps.currentVersion ?? PACKAGE_VERSION;
    this.runningNode = deps.runningNode ?? process.versions.node;
    this.env = deps.env ?? process.env;
    this.fetchFn = deps.fetch ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.random = deps.random ?? Math.random;
    this.probe = deps.probe ?? (() => probeInstallEnvironmentFromProcess({ env: this.env }));
    this.telemetryCi = deps.telemetryCi;
    this.cachePath = updateCachePath(this.homeDir, deps.cacheFileName ?? UPDATE_CACHE_FILE);
    this.skipPath = updateSkipPath(this.homeDir, UPDATE_SKIP_FILE);
    this.skipSchedule = deps.skipSchedule === true;
    this.executor = deps.executor ?? new ProductionUpdateExecutor();
    reconcileInterruptedUpdateAtBoot(this.homeDir, {
      now: this.now,
      ...(deps.isPidAlive ? { isPidAlive: deps.isPidAlive } : {}),
    });
    this.applyController = new UpdateApplyController({
      homeDir: this.homeDir,
      currentVersion: this.currentVersion,
      launch: deps.launch ?? captureProcessLaunchSpec(),
      executor: this.executor,
      drainDeadlineMs: deps.drainDeadlineMs ?? updateDrainDeadlineMs(this.env),
      now: this.now,
      hostUrl: () => this.hostUrl,
      globalPrefix: () => {
        try {
          return this.probe().globalPrefix;
        } catch {
          return null;
        }
      },
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    });
    this.restoreCache();
    if (!this.skipSchedule) this.scheduleNext(UPDATE_FIRST_CHECK_DELAY_MS);
  }

  dispose(): void {
    this.disposed = true;
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
  }

  configurePreflight(options: {
    signals: UpdatePreflightSignals;
    readers: UpdatePreflightReaders;
  }): void {
    this.preflightSignals = options.signals;
    this.preflightReaders = options.readers;
  }

  setWorkshopTurnsInFlight(fn: () => number): void {
    this.workshopTurnsInFlight = fn;
  }

  configureApply(options: { drain: UpdateDrain; store: RunStore }): void {
    this.applyController.configure(options);
  }

  setHostUrl(url: string): void {
    this.hostUrl = url;
  }

  bindHostStop(stop: () => Promise<void>): void {
    if (this.executor instanceof ProductionUpdateExecutor) {
      this.executor.bindStop(stop);
    }
  }

  isUpdateInProgress(): boolean {
    return this.applyController.isInProgress();
  }

  async apply(body: unknown): Promise<UpdateApplyResult> {
    return this.applyController.apply({
      body,
      status: this.getStatus(),
      preflight: (version) => this.preflight(version),
    });
  }

  async cancelApply(): Promise<UpdateCancelResult> {
    return this.applyController.cancel();
  }

  async preflight(version: string): Promise<UpdatePreflightOutcome> {
    const status = this.getStatus();
    if (this.preflightSignals === undefined || this.preflightReaders === undefined) {
      return { status: 409, code: "update_version_mismatch" };
    }
    const base = this.preflightSignals;
    const workshop = this.workshopTurnsInFlight;
    const signals: UpdatePreflightSignals =
      workshop === undefined
        ? base
        : {
            ...base,
            authorTurnsInFlight: () => base.authorTurnsInFlight() + workshop(),
          };
    return runUpdatePreflight({
      version,
      cachedLatest: status.latest,
      capability: status.capability,
      nodeOk: status.nodeOk,
      nodeUnsupportedReason: status.nodeUnsupportedReason,
      homeDir: this.homeDir,
      signals,
      readers: this.preflightReaders,
    });
  }

  getStatus(): UpdateStatus {
    const base = this.baseStatus(this.cached?.checkedAt ?? null);
    if (!base.checksEnabled || this.cached === null) return this.withSkipped(base);
    const merged = {
      ...this.cached,
      installMethod: base.installMethod,
      capability: base.capability,
      checksEnabled: true,
      checksDisabledReason: null,
      ...this.applyController.views(),
    };
    return this.withSkipped({
      ...merged,
      capability: this.materializeCapability(merged.capability, merged),
    });
  }

  skipLatest(): { ok: true; status: UpdateStatus } | { ok: false; code: "update_nothing_to_skip" } {
    const status = this.getStatus();
    if (status.latest === null) return { ok: false, code: "update_nothing_to_skip" };
    writeSkippedVersion(this.skipPath, status.latest);
    return { ok: true, status: this.getStatus() };
  }

  unskip(): UpdateStatus {
    clearSkippedVersion(this.skipPath);
    return this.getStatus();
  }

  setUpdateCheckEnabled(enabled: boolean): UpdateStatus {
    const settingsFilePath = path.join(this.homeDir, SETTINGS_FILE_NAME);
    writeUpdateCheckEnabled(settingsFilePath, enabled);
    return this.getStatus();
  }

  async checkNow(options?: { force?: boolean }): Promise<{ status: UpdateStatus; rateLimited?: boolean }> {
    const base = this.baseStatus(this.cached?.checkedAt ?? null);
    if (!base.checksEnabled) {
      this.cached = base;
      return { status: this.withSkipped(base) };
    }
    const now = this.now();
    if (!options?.force && now - this.lastManualCheckMs < UPDATE_MANUAL_CHECK_COOLDOWN_MS) {
      return { status: this.getStatus(), rateLimited: true };
    }
    this.lastManualCheckMs = now;
    const checked = await this.runCheck();
    this.persist(checked);
    return { status: this.getStatus() };
  }

  private materializeCapability(
    capability: UpdateCapability,
    status: Pick<UpdateStatus, "latest" | "current" | "kind" | "installMethod" | "available" | "nodeOk">,
  ): UpdateCapability {
    if (status.available && status.nodeOk === false && capability.kind === "auto") {
      return { kind: "notify", reason: "node_engine_unsupported" };
    }
    if (!status.available || status.latest === null || capability.kind !== "command") {
      return capability;
    }
    return pinUpdateCapability(capability, {
      targetVersion: status.latest,
      currentVersion: status.current,
      kind: status.kind,
      installMethod: status.installMethod,
    });
  }

  private withSkipped(status: UpdateStatus): UpdateStatus {
    const skippedVersion = readSkippedVersion(this.skipPath);
    const skipped = status.latest !== null && skippedVersion === status.latest;
    return { ...status, skipped };
  }

  private restoreCache(): void {
    const fromDisk = readUpdateCache(this.cachePath, this.now());
    if (fromDisk && fromDisk.current === this.currentVersion) this.cached = fromDisk;
  }

  private scheduleNext(delayMs: number): void {
    if (this.disposed || this.skipSchedule) return;
    if (this.scheduleTimer !== undefined) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = setTimeout(() => {
      void this.backgroundCheck();
    }, delayMs);
    this.scheduleTimer.unref?.();
  }

  private async backgroundCheck(): Promise<void> {
    if (this.disposed) return;
    const policy = this.policy();
    if (!policy.checksEnabled) {
      const status = this.baseStatus(null);
      this.cached = status;
      this.scheduleNext(this.intervalWithJitter());
      return;
    }
    const fromDisk = readUpdateCache(this.cachePath, this.now());
    if (fromDisk && fromDisk.current === this.currentVersion) {
      this.cached = fromDisk;
      this.scheduleNext(this.intervalWithJitter());
      return;
    }
    const checked = await this.runCheck();
    this.persist(checked);
    this.scheduleNext(this.intervalWithJitter());
  }

  private intervalWithJitter(): number {
    return UPDATE_CHECK_INTERVAL_MS + Math.floor(this.random() * UPDATE_CHECK_JITTER_MS);
  }

  private policy() {
    const settingsFilePath = path.join(this.homeDir, SETTINGS_FILE_NAME);
    return resolveUpdateCheckPolicy({
      env: this.env,
      descriptor: this.probe(),
      settingsFilePath,
      telemetryCi: this.telemetryCi,
    });
  }

  private baseStatus(checkedAt: string | null): UpdateStatus {
    const descriptor = this.probe();
    const policy = this.policy();
    return {
      current: this.currentVersion,
      latest: null,
      available: false,
      kind: null,
      skipped: false,
      installMethod: descriptor.method,
      capability: descriptor.capability,
      nodeOk: true,
      enginesNode: null,
      nodeUnsupportedReason: null,
      releases: [],
      checkedAt,
      lastCheckError: null,
      checksEnabled: policy.checksEnabled,
      checksDisabledReason: policy.checksDisabledReason,
      ...this.applyController.views(),
    };
  }

  private async runCheck(): Promise<UpdateStatus> {
    const descriptor = this.probe();
    const policy = this.policy();
    const checkedAt = new Date(this.now()).toISOString();
    const base = this.baseStatus(checkedAt);

    if (!policy.checksEnabled) {
      return { ...base, checkedAt };
    }

    const result = await checkReleasesFromRegistry(
      { fetch: this.fetchFn, env: this.env },
      {
        currentVersion: this.currentVersion,
        runningNode: this.runningNode,
        installMethod: descriptor.method,
      },
    );

    if (!result.ok) {
      return {
        ...base,
        lastCheckError: result.code,
      };
    }

    const status: UpdateStatus = {
      ...base,
      latest: result.latest,
      available: result.available,
      kind: result.kind,
      nodeOk: result.nodeOk,
      enginesNode: result.enginesNode,
      nodeUnsupportedReason:
        result.available && !result.nodeOk ? "node_engine_unsupported" : null,
      releases: result.releases,
      lastCheckError: null,
    };
    return {
      ...status,
      capability: this.materializeCapability(status.capability, status),
    };
  }

  private persist(status: UpdateStatus): void {
    this.cached = status;
    const expiresAt = new Date(this.now() + UPDATE_CHECK_INTERVAL_MS).toISOString();
    writeUpdateCache(this.cachePath, status, expiresAt);
  }
}

export function updateCheckExitCode(status: UpdateStatus): number {
  if (!status.checksEnabled) return 11;
  if (status.lastCheckError !== null) return 1;
  if (status.available) return 10;
  return 0;
}
