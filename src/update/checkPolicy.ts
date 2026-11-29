import { readTelemetryEnvSnapshot } from "../telemetry/envSnapshot.js";
import { UPDATE_CHECK_ENV, type ChecksDisabledReason } from "./constants.js";
import type { InstallDescriptor } from "./types.js";
import { readUpdateCheckEnabledFromFile } from "./updateSettings.js";

export type UpdateCheckPolicy = {
  checksEnabled: boolean;
  checksDisabledReason: ChecksDisabledReason | null;
};

export function resolveUpdateCheckPolicy(input: {
  env: NodeJS.ProcessEnv;
  descriptor: InstallDescriptor;
  settingsFilePath: string;
  telemetryCi?: string;
}): UpdateCheckPolicy {
  if (input.env[UPDATE_CHECK_ENV]?.trim() === "0") {
    return { checksEnabled: false, checksDisabledReason: "env" };
  }
  const fromSettings = readUpdateCheckEnabledFromFile(input.settingsFilePath);
  if (fromSettings === false) {
    return { checksEnabled: false, checksDisabledReason: "setting" };
  }
  const ci =
    input.telemetryCi ??
    readTelemetryEnvSnapshot().ci?.trim().toLowerCase();
  if (ci === "true") {
    return { checksEnabled: false, checksDisabledReason: "ci" };
  }
  if (input.descriptor.method === "managed") {
    return { checksEnabled: false, checksDisabledReason: "managed" };
  }
  if (input.descriptor.method === "source") {
    return { checksEnabled: false, checksDisabledReason: "source" };
  }
  return { checksEnabled: true, checksDisabledReason: null };
}