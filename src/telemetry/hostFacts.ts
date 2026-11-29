import { existsSync } from "node:fs";
import { PACKAGE_VERSION } from "../package-meta.js";
import type { TelemetryEnvSnapshot } from "./envSnapshot.js";
import { readTelemetryEnvSnapshot } from "./envSnapshot.js";
import type {
  TelemetryEventProperties,
  TelemetryInstallType,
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

export function detectInstallType(input: {
  snapshot: TelemetryEnvSnapshot;
  docker: boolean;
}): TelemetryInstallType {
  if (input.snapshot.ci?.trim().toLowerCase() === "true") return "ci";
  if (input.docker) return "docker";
  return "npm";
}

export function hostStartedProperties(input?: {
  version?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  snapshot?: TelemetryEnvSnapshot;
  docker?: boolean;
  env?: NodeJS.ProcessEnv;
}): TelemetryEventProperties["host_started"] {
  const env = input?.env ?? process.env;
  const docker = input?.docker ?? (existsSync("/.dockerenv") || env.STAGEFLOW_IN_DOCKER === "1");
  return {
    ...stageflowVersionParts(input?.version ?? PACKAGE_VERSION),
    os: telemetryOperatingSystem(input?.platform ?? process.platform),
    install_type: detectInstallType({
      snapshot: input?.snapshot ?? readTelemetryEnvSnapshot(),
      docker,
    }),
    node_major: nodeMajorVersion(input?.nodeVersion ?? process.versions.node),
  };
}
