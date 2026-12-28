import {
  loginWithApiKey,
  type ProviderAuthContext,
} from "./providerAuth.js";
import {
  readSecretFromEnvOrFile,
  SecretFromEnvError,
} from "../config/secretFromEnvOrFile.js";

const PROVIDER_KEY_RE = /^STAGEFLOW_PROVIDER_([A-Za-z0-9_]+)_API_KEY$/;
const PROVIDER_FILE_RE = /^STAGEFLOW_PROVIDER_([A-Za-z0-9_]+)_API_KEY_FILE$/;

export type BootProviderResult = {
  configured: string[];
  failures: Array<{ providerId: string; code: string; message: string }>;
};

export type BootProviderOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  requireProviders?: string[];
  authContext?: ProviderAuthContext;
  logError?: (message: string) => void;
};

type DiscoveredProvider = {
  /** Raw ID segment as it appeared in the env key (casing preserved). */
  envId: string;
  /** Provider id passed to login (lowercased). */
  providerId: string;
};

function discoverProviders(env: NodeJS.ProcessEnv): DiscoveredProvider[] {
  const byLower = new Map<string, DiscoveredProvider>();
  for (const key of Object.keys(env)) {
    let envId: string | undefined;
    const plain = key.match(PROVIDER_KEY_RE);
    if (plain) envId = plain[1];
    else {
      const file = key.match(PROVIDER_FILE_RE);
      if (file) envId = file[1];
    }
    if (envId === undefined) continue;
    const providerId = envId.toLowerCase().replace(/_/g, "-");
    if (!byLower.has(providerId)) {
      byLower.set(providerId, { envId, providerId });
    }
  }
  return [...byLower.values()].sort((a, b) =>
    a.providerId.localeCompare(b.providerId),
  );
}

export type ProviderEnvCredentialState =
  | "set"
  | "blank"
  | "unreadable"
  | "conflict";

export type ProviderEnvCredential = {
  providerId: string;
  envId: string;
  state: ProviderEnvCredentialState;
};

export type ResolvedProviderEnvCredential =
  | {
      state: "set";
      providerId: string;
      envId: string;
      secret: string;
    }
  | { state: "blank"; providerId: string; envId: string }
  | {
      state: "conflict";
      providerId: string;
      envId: string;
      error: SecretFromEnvError;
    }
  | {
      state: "unreadable";
      providerId: string;
      envId: string;
      error: SecretFromEnvError;
    };

function classifySecretFromEnvError(err: unknown): "conflict" | "unreadable" {
  if (err instanceof SecretFromEnvError && err.kind !== undefined) {
    return err.kind;
  }
  return "unreadable";
}

export function resolveProviderEnvCredential(
  env: NodeJS.ProcessEnv,
  discovered: DiscoveredProvider,
): ResolvedProviderEnvCredential {
  const { envId, providerId } = discovered;
  const envName = `STAGEFLOW_PROVIDER_${envId}_API_KEY`;
  try {
    const secret = readSecretFromEnvOrFile(env, envName);
    if (secret === undefined || secret.trim().length === 0) {
      return { state: "blank", providerId, envId };
    }
    return { state: "set", providerId, envId, secret: secret.trim() };
  } catch (err) {
    if (!(err instanceof SecretFromEnvError)) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        state: "unreadable",
        providerId,
        envId,
        error: new SecretFromEnvError(message, "unreadable"),
      };
    }
    const kind = classifySecretFromEnvError(err);
    return kind === "conflict"
      ? { state: "conflict", providerId, envId, error: err }
      : { state: "unreadable", providerId, envId, error: err };
  }
}

/** Env-discovered provider credentials using the same rules as Host boot. */
export function listProviderEnvCredentials(
  env: NodeJS.ProcessEnv,
): ProviderEnvCredential[] {
  return discoverProviders(env).map((discovered) => {
    const resolved = resolveProviderEnvCredential(env, discovered);
    return {
      envId: discovered.envId,
      providerId: discovered.providerId,
      state: resolved.state,
    };
  });
}

/**
 * Configure providers from STAGEFLOW_PROVIDER_<ID>_API_KEY / _FILE at Host boot.
 * Soft-fails unreadable/rejected keys by default; requireProviders makes missing ids fatal.
 */
export async function bootProviderConfig(
  options: BootProviderOptions,
): Promise<BootProviderResult> {
  const env = options.env ?? process.env;
  const logError =
    options.logError ?? ((message: string) => console.error(message));
  const configured: string[] = [];
  const failures: BootProviderResult["failures"] = [];

  for (const discovered of discoverProviders(env)) {
    const resolved = resolveProviderEnvCredential(env, discovered);
    if (resolved.state === "conflict") {
      throw resolved.error;
    }
    if (resolved.state === "blank") continue;
    if (resolved.state === "unreadable") {
      const { providerId, error } = resolved;
      failures.push({ providerId, code: error.code, message: error.message });
      logError(`stageflow: provider ${providerId} boot failed: ${error.message}`);
      continue;
    }
    try {
      await loginWithApiKey(
        options.cwd,
        resolved.providerId,
        resolved.secret,
        options.authContext,
        { telemetry: false },
      );
      configured.push(resolved.providerId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({
        providerId: resolved.providerId,
        code: "provider_not_configured",
        message,
      });
      logError(`stageflow: provider ${resolved.providerId} boot failed: ${message}`);
    }
  }

  const required = (options.requireProviders ?? []).map((id) =>
    id.toLowerCase(),
  );
  const missing = required.filter((id) => !configured.includes(id));
  if (missing.length > 0) {
    throw new Error(
      `STAGEFLOW_REQUIRE_PROVIDERS: missing configured providers: ${missing.join(", ")}`,
    );
  }

  return { configured, failures };
}
