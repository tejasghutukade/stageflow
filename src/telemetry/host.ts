import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger as rootLogger } from "../logging/logger.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  TelemetryConsentError,
  createTelemetryConsent,
  type TelemetryConsentService,
} from "./consent.js";
import { readTelemetryEnvSnapshot } from "./envSnapshot.js";
import { bindHostTelemetryEmitter, createTelemetryEmitter, type TelemetryEmitter } from "./emitter.js";
import type { TelemetryEventProperties, TelemetryInstallType, TelemetryOs } from "./registry.js";
import type { TelemetrySink } from "./sink.js";

export type TelemetryHostContext = {
  version?: string;
  platform?: string;
  env?: NodeJS.ProcessEnv;
  ci?: string | undefined;
  nodeVersion?: string;
  modulePath?: string;
};

export type HostTelemetry = {
  consent: TelemetryConsentService;
  emitter: TelemetryEmitter;
};

function telemetryOs(platform: string): TelemetryOs {
  if (platform === "darwin" || platform === "linux" || platform === "win32") return platform;
  return "other";
}

function telemetryNodeMajor(version: string): number {
  const major = Number(version.split(".")[0]);
  if (!Number.isInteger(major) || major < 0) return 0;
  if (major > 99) return 99;
  return major;
}

function telemetryInstallType(
  env: NodeJS.ProcessEnv,
  ci: string | undefined,
  modulePath: string,
): TelemetryInstallType {
  if (env.STAGEFLOW_IN_DOCKER === "1") return "docker";
  if (ci?.trim().toLowerCase() === "true") return "ci";
  if (modulePath.includes(`${path.sep}node_modules${path.sep}`)) return "npm";
  return "source";
}

export function telemetryHostProperties(
  input: TelemetryHostContext = {},
): TelemetryEventProperties["host_started"] {
  const env = input.env ?? process.env;
  const ci = "ci" in input ? input.ci : readTelemetryEnvSnapshot().ci;
  const modulePath = input.modulePath ?? fileURLToPath(import.meta.url);
  return {
    app_version: input.version ?? PACKAGE_VERSION,
    os: telemetryOs(input.platform ?? process.platform),
    install_type: telemetryInstallType(env, ci, modulePath),
    node_major: telemetryNodeMajor(input.nodeVersion ?? process.versions.node),
  };
}

function openConsent(): TelemetryConsentService {
  return createTelemetryConsent({
    homeDir: globalStageflowHome(),
    snapshot: readTelemetryEnvSnapshot(),
  });
}

function liveConsent(): TelemetryConsentService {
  return {
    getState: () => openConsent().getState(),
    setEnabled: (enabled, promptedVersion) => openConsent().setEnabled(enabled, promptedVersion),
    resetInstallId: () => openConsent().resetInstallId(),
    isTelemetryEnabled: () => openConsent().isTelemetryEnabled(),
  };
}

function unavailableConsent(): TelemetryConsentService {
  const fail = (): never => {
    throw new TelemetryConsentError(
      "TELEMETRY_STORAGE_FAILED",
      "Telemetry consent file could not be written",
    );
  };
  return {
    getState: fail,
    setEnabled: fail,
    resetInstallId: fail,
    isTelemetryEnabled: () => false,
  };
}

export function startHostTelemetry(options: { sink?: TelemetrySink } = {}): HostTelemetry {
  let consent: TelemetryConsentService;
  try {
    openConsent().isTelemetryEnabled();
    consent = liveConsent();
  } catch {
    rootLogger.child({ component: "telemetry" }).debug(
      "telemetry.consent_failed",
      "telemetry consent could not be read",
    );
    consent = unavailableConsent();
  }
  const emitter = createTelemetryEmitter({
    consent,
    sink: options.sink,
  });
  bindHostTelemetryEmitter(emitter);
  emitter.emitTelemetryEvent("host_started", telemetryHostProperties());
  return { consent, emitter };
}
