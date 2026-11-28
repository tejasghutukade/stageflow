import { globalStageflowHome } from "../project/globalHome.js";
import {
  createTelemetryConsent,
  TelemetryConsentError,
  type TelemetryConsentState,
  type TelemetryLock,
} from "../telemetry/consent.js";
import {
  readTelemetryEnvSnapshot,
  type TelemetryEnvSnapshot,
} from "../telemetry/envSnapshot.js";

export const TELEMETRY_USAGE = `Usage:
  sf telemetry status [--json]
  sf telemetry on [--json]
  sf telemetry off [--json]

Read and change anonymous product telemetry consent (off by default). Does not send network traffic.
Exit 0 on success; 1 on error or when consent is locked.`;

function normalized(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function doNotTrackLocks(value: string | undefined): boolean {
  const flag = normalized(value);
  return flag === "1" || flag === "true";
}

function telemetryFlagOn(value: string | undefined): boolean {
  const flag = normalized(value);
  return flag === "1" || flag === "true";
}

function lockEnvLabel(snapshot: TelemetryEnvSnapshot): string {
  if (doNotTrackLocks(snapshot.doNotTrack)) return "DO_NOT_TRACK";
  return "STAGEFLOW_TELEMETRY=0";
}

export function lockCause(snapshot: TelemetryEnvSnapshot, locked: TelemetryLock): string | null {
  if (locked === "env") return lockEnvLabel(snapshot);
  if (locked === "ci") return "CI=true";
  return null;
}

function yn(value: boolean): string {
  return value ? "yes" : "no";
}

export function formatTelemetryStatus(
  state: TelemetryConsentState,
  snapshot: TelemetryEnvSnapshot,
): string[] {
  const lines = [
    `enabled: ${yn(state.enabled)}`,
    `stored: ${yn(state.storedEnabled)}`,
    state.locked === null
      ? "lock: none"
      : `lock: ${state.locked} (${lockCause(snapshot, state.locked)})`,
    `install_id: ${state.installId}`,
  ];
  if (
    state.locked === null &&
    telemetryFlagOn(snapshot.stageflowTelemetry) &&
    !doNotTrackLocks(snapshot.doNotTrack)
  ) {
    lines.push("note: Telemetry is forced on by STAGEFLOW_TELEMETRY=1");
  }
  return lines;
}

function printState(
  state: TelemetryConsentState,
  snapshot: TelemetryEnvSnapshot,
  json: boolean,
  log: (line: string) => void,
): void {
  if (json) {
    log(JSON.stringify(state));
    return;
  }
  for (const line of formatTelemetryStatus(state, snapshot)) {
    log(line);
  }
}

type ParsedTelemetryArgs = {
  help: boolean;
  json: boolean;
  subcommand?: string;
};

function parseTelemetryArgs(args: string[]): ParsedTelemetryArgs {
  if (args.length === 0) return { help: false, json: false };
  if (args[0] === "--help" || args[0] === "-h") return { help: true, json: false };
  const subcommand = args[0];
  let json = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") return { help: true, json };
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return { help: false, json, subcommand };
}

export type TelemetryCommandIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIo: TelemetryCommandIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

export function runTelemetryCommand(
  args: string[],
  options: { io?: Partial<TelemetryCommandIo> } = {},
): number {
  const out: TelemetryCommandIo = { ...defaultIo, ...options.io };
  try {
    const parsed = parseTelemetryArgs(args);
    if (parsed.help) {
      out.error(TELEMETRY_USAGE);
      return 0;
    }
    if (!parsed.subcommand) {
      out.error(TELEMETRY_USAGE);
      return 1;
    }
    if (
      parsed.subcommand !== "status" &&
      parsed.subcommand !== "on" &&
      parsed.subcommand !== "off"
    ) {
      out.error(`Unknown telemetry subcommand: ${parsed.subcommand}`);
      out.error(TELEMETRY_USAGE);
      return 1;
    }

    const snapshot = readTelemetryEnvSnapshot();
    const consent = createTelemetryConsent({
      homeDir: globalStageflowHome(),
      snapshot,
    });

    if (parsed.subcommand === "status") {
      printState(consent.getState(), snapshot, parsed.json, out.log);
      return 0;
    }

    const enabled = parsed.subcommand === "on";
    try {
      const state = consent.setEnabled(enabled);
      printState(state, snapshot, parsed.json, out.log);
      return 0;
    } catch (err) {
      if (err instanceof TelemetryConsentError && err.code === "TELEMETRY_LOCKED") {
        const locked = consent.getState().locked;
        const cause = lockCause(snapshot, locked);
        const detail = cause ? ` (${cause})` : "";
        out.error(`Telemetry consent is locked${detail}`);
        return 1;
      }
      throw err;
    }
  } catch (err) {
    out.error(err instanceof Error ? err.message : String(err));
    out.error(TELEMETRY_USAGE);
    return 1;
  }
}