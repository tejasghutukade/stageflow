import { PACKAGE_VERSION } from "../package-meta.js";
import { createInstallProbeInputFromProcess } from "../update/liveInstallProbe.js";
import { detectInstallType, probeInstallEnvironment } from "../update/installProbe.js";
import type { InstallProbeInput } from "../update/types.js";
import type { TelemetryEnvSnapshot } from "./envSnapshot.js";
import { readTelemetryEnvSnapshot } from "./envSnapshot.js";
import type {
  TelemetryEventProperties,
  TelemetryOperatingSystem,
} from "./registry.js";

export function telemetryOperatingSystem(platform: NodeJS.Platform): TelemetryOperatingSystem {
  if (platform === "darwin" || platform === "linux" || platform === "win32") return platform;
  return "other";
}

export function stageflowVersionParts(version: string): {
  version_major: number;
  version_minor: number;
  version_patch: number;
} {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return { version_major: 0, version_minor: 0, version_patch: 0 };
  return {
    version_major: Number(match[1]),
    version_minor: Number(match[2]),
    version_patch: Number(match[3]),
  };
}

export function nodeMajorVersion(nodeVersion: string): number {
  const major = Number(nodeVersion.split(".")[0]);
  return Number.isInteger(major) && major >= 0 ? major : 0;
}

export function hostStartedProperties(input?: {
  version?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  snapshot?: TelemetryEnvSnapshot;
  docker?: boolean;
  env?: NodeJS.ProcessEnv;
  installProbe?: InstallProbeInput;
}): TelemetryEventProperties["host_started"] {
  const env = input?.env ?? process.env;
  const snapshot = input?.snapshot ?? readTelemetryEnvSnapshot();
  const probeEnv = { ...env };
  if (input?.docker === false) {
    delete probeEnv.STAGEFLOW_IN_DOCKER;
  } else if (input?.docker === true) {
    probeEnv.STAGEFLOW_IN_DOCKER = "1";
  }
  const descriptor = probeInstallEnvironment(
    input?.installProbe ??
      createInstallProbeInputFromProcess({
        env: probeEnv,
        platform: input?.platform,
        dockerenvExists:
          input?.docker === undefined ? undefined : input.docker ? true : false,
      }),
  );
  return {
    ...stageflowVersionParts(input?.version ?? PACKAGE_VERSION),
    os: telemetryOperatingSystem(input?.platform ?? process.platform),
    install_type: detectInstallType({ snapshot, descriptor }),
    node_major: nodeMajorVersion(input?.nodeVersion ?? process.versions.node),
  };
}
