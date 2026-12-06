import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { TelemetryEnvSnapshot } from "./envSnapshot.js";

export type TelemetryLock = "env" | "ci" | null;

export type TelemetryConsentState = {
  enabled: boolean;
  storedEnabled: boolean;
  locked: TelemetryLock;
  forcedOn: boolean;
  installId: string;
  promptedVersion: number | null;
  decidedAt: string | null;
};

export type TelemetryConsentErrorCode = "TELEMETRY_LOCKED" | "TELEMETRY_STORAGE_FAILED";

export class TelemetryConsentError extends Error {
  readonly code: TelemetryConsentErrorCode;

  constructor(code: TelemetryConsentErrorCode, message: string) {
    super(message);
    this.name = "TelemetryConsentError";
    this.code = code;
  }
}

export type TelemetryConsentService = {
  getState(): TelemetryConsentState;
  setEnabled(enabled: boolean, promptedVersion?: number): TelemetryConsentState;
  resetInstallId(): TelemetryConsentState;
  isTelemetryEnabled(): boolean;
};

type StoredConsent = {
  enabled: boolean;
  decidedAt: string | null;
  promptedVersion: number | null;
  installId: string;
};

type LockPolicy = {
  locked: TelemetryLock;
  forceEnabled: boolean;
};

const FILE_NAME = "telemetry.json";

function normalized(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function doNotTrackLocks(value: string | undefined): boolean {
  const flag = normalized(value);
  return flag === "1" || flag === "true";
}

function telemetryFlag(value: string | undefined): "on" | "off" | "unset" {
  const flag = normalized(value);
  if (flag === "1" || flag === "true") return "on";
  if (flag === "0" || flag === "false") return "off";
  return "unset";
}

function ciLocks(value: string | undefined): boolean {
  return normalized(value) === "true";
}

function lockPolicy(snapshot: TelemetryEnvSnapshot): LockPolicy {
  const flag = telemetryFlag(snapshot.stageflowTelemetry);
  if (doNotTrackLocks(snapshot.doNotTrack) || flag === "off") {
    return { locked: "env", forceEnabled: false };
  }
  if (flag === "on") return { locked: null, forceEnabled: true };
  if (ciLocks(snapshot.ci)) return { locked: "ci", forceEnabled: false };
  return { locked: null, forceEnabled: false };
}

export type TelemetryLockCause = "DO_NOT_TRACK" | "STAGEFLOW_TELEMETRY=0" | "CI=true";

export function telemetryLockCause(snapshot: TelemetryEnvSnapshot): TelemetryLockCause | null {
  if (doNotTrackLocks(snapshot.doNotTrack)) return "DO_NOT_TRACK";
  const flag = telemetryFlag(snapshot.stageflowTelemetry);
  if (flag === "off") return "STAGEFLOW_TELEMETRY=0";
  if (flag === "unset" && ciLocks(snapshot.ci)) return "CI=true";
  return null;
}

export function telemetryForcedOn(snapshot: TelemetryEnvSnapshot): boolean {
  return lockPolicy(snapshot).forceEnabled;
}

function effectiveEnabled(stored: boolean, policy: LockPolicy): boolean {
  if (policy.locked !== null) return false;
  if (policy.forceEnabled) return true;
  return stored;
}

function isStoredConsent(value: unknown): value is StoredConsent {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") return false;
  if (record.decidedAt !== null && typeof record.decidedAt !== "string") return false;
  if (
    record.promptedVersion !== null &&
    (typeof record.promptedVersion !== "number" || !Number.isInteger(record.promptedVersion))
  ) {
    return false;
  }
  return typeof record.installId === "string" && record.installId.length > 0;
}

function atomicWrite(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, file);
    chmodSync(file, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* the temp file may not exist */
    }
    throw error;
  }
}

function freshRecord(): StoredConsent {
  return {
    enabled: false,
    decidedAt: null,
    promptedVersion: null,
    installId: randomUUID(),
  };
}

export function createTelemetryConsent(options: {
  homeDir: string;
  snapshot: TelemetryEnvSnapshot;
}): TelemetryConsentService {
  const file = path.join(options.homeDir, FILE_NAME);
  const policy = lockPolicy(options.snapshot);
  let cache: { key: string; record: StoredConsent } | undefined;

  function fileKey(): string | undefined {
    try {
      const st = statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      throw new TelemetryConsentError(
        "TELEMETRY_STORAGE_FAILED",
        "Telemetry consent file is unreadable",
      );
    }
  }

  function remember(record: StoredConsent): void {
    try {
      const st = statSync(file);
      cache = { key: `${st.mtimeMs}:${st.size}`, record };
    } catch {
      cache = undefined;
    }
  }

  function writeRecord(record: StoredConsent): void {
    try {
      atomicWrite(file, `${JSON.stringify({
        enabled: record.enabled,
        decidedAt: record.decidedAt,
        promptedVersion: record.promptedVersion,
        installId: record.installId,
      }, null, 2)}\n`);
    } catch (error) {
      cache = undefined;
      if (error instanceof TelemetryConsentError) throw error;
      throw new TelemetryConsentError(
        "TELEMETRY_STORAGE_FAILED",
        "Telemetry consent file could not be written",
      );
    }
    remember(record);
  }

  function readRecord(): StoredConsent {
    const key = fileKey();
    if (key !== undefined && cache?.key === key) return cache.record;
    if (key === undefined) {
      const created = freshRecord();
      writeRecord(created);
      return created;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new TelemetryConsentError(
        "TELEMETRY_STORAGE_FAILED",
        "Telemetry consent file is unreadable",
      );
    }
    if (!isStoredConsent(parsed)) {
      throw new TelemetryConsentError(
        "TELEMETRY_STORAGE_FAILED",
        "Telemetry consent file is invalid",
      );
    }
    const record = {
      enabled: parsed.enabled,
      decidedAt: parsed.decidedAt,
      promptedVersion: parsed.promptedVersion,
      installId: parsed.installId,
    };
    cache = { key, record };
    return record;
  }

  function toState(record: StoredConsent): TelemetryConsentState {
    return {
      enabled: effectiveEnabled(record.enabled, policy),
      storedEnabled: record.enabled,
      locked: policy.locked,
      forcedOn: policy.forceEnabled,
      installId: record.installId,
      promptedVersion: record.promptedVersion,
      decidedAt: record.decidedAt,
    };
  }

  return {
    getState() {
      return toState(readRecord());
    },
    setEnabled(enabled, promptedVersion) {
      if (policy.locked !== null) {
        throw new TelemetryConsentError("TELEMETRY_LOCKED", "Telemetry consent is locked");
      }
      if (policy.forceEnabled) {
        throw new TelemetryConsentError("TELEMETRY_LOCKED", "Telemetry is forced on by STAGEFLOW_TELEMETRY=1");
      }
      const current = readRecord();
      const next: StoredConsent = {
        enabled,
        decidedAt: new Date().toISOString(),
        promptedVersion: promptedVersion !== undefined ? promptedVersion : current.promptedVersion,
        installId: current.installId,
      };
      writeRecord(next);
      return toState(next);
    },
    resetInstallId() {
      if (policy.locked !== null) {
        throw new TelemetryConsentError("TELEMETRY_LOCKED", "Telemetry consent is locked");
      }
      const current = readRecord();
      const next: StoredConsent = { ...current, installId: randomUUID() };
      writeRecord(next);
      return toState(next);
    },
    isTelemetryEnabled() {
      if (policy.locked !== null) return false;
      if (policy.forceEnabled) return true;
      return readRecord().enabled;
    },
  };
}
