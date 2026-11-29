import path from "node:path";
import { PACKAGE_VERSION } from "../package-meta.js";
import { readUpdateCache, updateCachePath } from "../update/cache.js";
import { UPDATE_CACHE_FILE } from "../update/constants.js";
import { reconcileInterruptedUpdateAtBoot } from "../update/interruptedAtBoot.js";
import { interruptedRecoveryView } from "../update/recovery.js";
import { readLatestUpdateJournal, viewsFromJournal } from "../update/journal.js";
import { probeInstallEnvironmentFromProcess } from "../update/liveInstallProbe.js";
import type { InstallDescriptor } from "../update/types.js";
import type { UpdateStatus } from "../update/statusTypes.js";

export type DoctorUpdateSection = {
  installMethod: UpdateStatus["installMethod"];
  capability: UpdateStatus["capability"];
  current: string;
  latest: string | null;
  available: boolean;
  checksEnabled: boolean;
  interrupted: {
    step: string;
    fromVersion: string;
    toVersion: string;
    backupPath: string | null;
    recoveryInstructions: string;
  } | null;
};

export function readDoctorUpdateSection(options: {
  homeDir: string;
  now?: () => number;
  currentVersion?: string;
  probe?: () => InstallDescriptor;
}): DoctorUpdateSection {
  const now = options.now ?? (() => Date.now());
  const nowMs = now();
  reconcileInterruptedUpdateAtBoot(options.homeDir, { now });
  const descriptor = (options.probe ?? (() => probeInstallEnvironmentFromProcess()))();
  const cachePath = updateCachePath(options.homeDir, UPDATE_CACHE_FILE);
  const cached = readUpdateCache(cachePath, nowMs);
  const journal = readLatestUpdateJournal(options.homeDir);
  const recovery = interruptedRecoveryView(journal);
  const views = viewsFromJournal(journal);
  const current = options.currentVersion ?? PACKAGE_VERSION;

  return {
    installMethod: descriptor.method,
    capability: descriptor.capability,
    current: cached?.current ?? current,
    latest: cached?.latest ?? null,
    available: cached?.available ?? false,
    checksEnabled: cached?.checksEnabled ?? true,
    interrupted:
      recovery ??
      (views.lastOutcome?.status === "interrupted"
        ? {
            step: views.lastOutcome.step,
            fromVersion: views.lastOutcome.fromVersion ?? journal?.fromVersion ?? current,
            toVersion: views.lastOutcome.toVersion ?? journal?.toVersion ?? current,
            backupPath: views.lastOutcome.backupPath ?? journal?.backupPath ?? null,
            recoveryInstructions:
              views.lastOutcome.recoveryInstructions ??
              "See the update log under the data directory for manual recovery steps.",
          }
        : null),
  };
}

export function doctorUpdateCachePath(homeDir: string): string {
  return path.join(homeDir, UPDATE_CACHE_FILE);
}