import type { OwnerScope } from "../owner/ownerScope.js";
import { existsSync } from "node:fs";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { mkdir, writeFile, chmod, access } from "node:fs/promises";
import path from "node:path";
import { CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import type {
  AuthEvent,
  AuthInteraction,
  AuthPrompt,
  Provider,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  parseCredentialSource,
  readCredentialSourceFromContext,
  resolveCredentialBinding,
  writeCredentialSourceToContext,
  isUsableAuthFile,
} from "../runtime/credentialBinding.js";
import { createHostModelAccess } from "../models/localModelAccess.js";
import type { ModelAccess } from "../models/modelAccess.js";
import { getRequestOwner } from "../owner/context.js";
import { getCursorHostStatus } from "./cursorProvider.js";
import {
  readPersistedCredentialSourceFromContext,
} from "../runtime/settingsFile.js";
import type { CredentialSource } from "../runtime/settingsFile.js";
import { resolveProjectContext } from "../project/resolveProjectContext.js";
import { TYPESAFE_PROVIDER_ID } from "../evals/triage/constants.js";
import {
  clearTypesafeApiKey,
  isTypesafeProviderId,
  storeTypesafeApiKeyAtPath,
  typesafeAuthStatus,
  withTypesafeProvider,
} from "./typesafeProvider.js";
import { emitProviderConnected } from "../telemetry/productEvents.js";
import { defineErrorTag } from "../effect/errorTag.js";

export type ProviderSummary = {
  id: string;
  name: string;
  supportsApiKey: boolean;
  supportsOauth: boolean;
  oauthLabel?: string;
};

export type LoginCapableProvider = {
  id: string;
  name: string;
  apiKeyLogin: boolean;
  oauth: boolean;
  oauthLabel?: string;
};

export type ProviderAuthStatus = {
  providerId: string;
  configured: boolean;
  authKind?: "api_key" | "oauth" | "none";
  source?: string;
};

export type ProvidersListResult = {
  authShell: "pi";
  via: "pi";
  providers: ProviderSummary[];
};

export type ProvidersDetectResult = {
  credentialSource?: CredentialSource;
  provisional: boolean;
  source: CredentialSource;
  authConfigured: boolean;
  cursorSdkReady: boolean;
  cursorApiKeyConfigured: boolean;
};

/** @deprecated Use ProvidersDetectResult */
export type PiHomeDetectResult = ProvidersDetectResult;

export type ProviderAuthRuntime = {
  getProviders(): readonly Provider[];
  getProvider(providerId: string): Provider | undefined;
  getProviderAuthStatus(providerId: string): {
    configured: boolean;
    source?: string;
    label?: string;
  };
  listCredentials(): Promise<
    readonly { providerId: string; type: "api_key" | "oauth" }[]
  >;
  checkAuth(
    providerId: string,
  ): Promise<{ source?: string; type: "api_key" | "oauth" } | undefined>;
  login(
    providerId: string,
    type: "api_key" | "oauth",
    interaction: AuthInteraction,
  ): Promise<unknown>;
  logout(providerId: string): Promise<void>;
};

export type CreateProviderAuthRuntime = (
  authPath: string,
) => Promise<ProviderAuthRuntime>;

export type MutationLock = {
  withMutationLock<T>(fn: () => Promise<T>): Promise<T>;
};

export type ProviderAuthContext = {
  createRuntime: CreateProviderAuthRuntime;
  lock: MutationLock;
};

export function makeMutationLock(): MutationLock {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn, fn);
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

export class ProviderAuthError extends Error {
  declare readonly _tag: "ProviderAuthError";
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ProviderAuthError";
    this.status = status;
  }
}

defineErrorTag(ProviderAuthError, "ProviderAuthError");

function authAttempt<A>(run: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

type AccessBackedProviderAuthRuntime = CreateProviderAuthRuntime & { accessBacked: true };

function isAccessBacked(create: CreateProviderAuthRuntime): create is AccessBackedProviderAuthRuntime {
  return (create as Partial<AccessBackedProviderAuthRuntime>).accessBacked === true;
}

/** Provider login, logout and status open Pi's runtime through the Host's model access. */
/** `owner`: whose credentials the runtime opens. Omitted, the request's owner (the CLI runs as the local owner). */
export function createProviderAuthRuntime(access: ModelAccess, owner?: OwnerScope): AccessBackedProviderAuthRuntime {
  const create: CreateProviderAuthRuntime = async (authPath) => {
    const runtime = await access.openModelRuntime({
      owner: owner ?? getRequestOwner(),
      purpose: "provider-auth",
      binding: { authPath },
      refreshOnCreate: false,
    });
    if (runtime === undefined) throw new ProviderAuthError("Provider auth is unavailable", 500);
    return runtime;
  };
  return Object.assign(create, { accessBacked: true as const });
}

const defaultCreateRuntime = createProviderAuthRuntime(createHostModelAccess());

async function ensurePiAuthFile(authPath: string): Promise<string> {
  return runEffect(
    authAttempt(async () => {
      const resolved = path.resolve(authPath);
      await mkdir(path.dirname(resolved), { recursive: true });
      try {
        await access(resolved);
      } catch {
        await writeFile(resolved, "{}\n", { encoding: "utf8", mode: 0o600 });
      }
      try {
        await chmod(resolved, 0o600);
      } catch {
      }
      return resolved;
    }),
  );
}

export const defaultContext: ProviderAuthContext = {
  createRuntime: defaultCreateRuntime,
  lock: makeMutationLock(),
};

export async function openRuntime(
  cwd: string,
  ctx: ProviderAuthContext = defaultContext,
): Promise<ProviderAuthRuntime> {
  return runEffect(
    authAttempt(async () => {
      const binding = resolveCredentialBinding(cwd);
      return ctx.createRuntime(binding.authPath);
    }),
  );
}

function catalogRuntime(): ProviderAuthRuntime {
  const providers = builtinProviders();
  return {
    getProviders: () => providers,
    getProvider: (id) => providers.find((provider) => provider.id === id),
    getProviderAuthStatus: () => ({ configured: false }),
    listCredentials: async () => [],
    checkAuth: async () => undefined,
    login: async () => {
      throw new ProviderAuthError("Provider login failed", 500);
    },
    logout: async () => {
      throw new ProviderAuthError("Provider logout failed", 500);
    },
  };
}

async function openReadRuntime(
  cwd: string,
  ctx: ProviderAuthContext,
): Promise<ProviderAuthRuntime> {
  const binding = resolveCredentialBinding(cwd);
  // Opening Pi's runtime writes auth.json when that file is missing.
  if (
    isAccessBacked(ctx.createRuntime) &&
    !existsSync(binding.authPath)
  ) {
    return catalogRuntime();
  }
  return ctx.createRuntime(binding.authPath);
}

export function isLoginCapable(provider: {
  auth?: { oauth?: unknown; apiKey?: { login?: unknown } };
}): boolean {
  return (
    provider.auth?.oauth != null || provider.auth?.apiKey?.login != null
  );
}

export function listLoginCapableProviders(
  runtime: Pick<ProviderAuthRuntime, "getProviders">,
): LoginCapableProvider[] {
  return runtime
    .getProviders()
    .filter(isLoginCapable)
    .map((provider) => {
      const apiKeyLogin = provider.auth?.apiKey?.login != null;
      const oauth = provider.auth?.oauth != null;
      const oauthName =
        oauth && provider.auth?.oauth && "name" in provider.auth.oauth
          ? provider.auth.oauth.name
          : undefined;
      return {
        id: provider.id,
        name: provider.name,
        apiKeyLogin,
        oauth,
        ...(typeof oauthName === "string" && oauthName.length > 0
          ? { oauthLabel: oauthName }
          : {}),
      };
    });
}

function mapProvider(provider: Provider): ProviderSummary {
  const supportsApiKey = provider.auth.apiKey?.login != null;
  const supportsOauth = provider.auth.oauth !== undefined;
  const oauthLabel =
    supportsOauth && typeof provider.auth.oauth?.name === "string"
      ? provider.auth.oauth.name
      : undefined;
  return {
    id: provider.id,
    name: provider.name,
    supportsApiKey,
    supportsOauth,
    ...(oauthLabel !== undefined && oauthLabel.length > 0
      ? { oauthLabel }
      : {}),
  };
}

function safeStatus(
  providerId: string,
  status: { configured: boolean; source?: string; label?: string },
  authKind?: "api_key" | "oauth" | "none",
): ProviderAuthStatus {
  const out: ProviderAuthStatus = {
    providerId,
    configured: status.configured,
  };
  if (authKind !== undefined) {
    out.authKind = authKind;
  }
  if (typeof status.source === "string" && status.source.length > 0) {
    out.source = status.source;
  } else if (typeof status.label === "string" && status.label.length > 0) {
    out.source = status.label;
  }
  return out;
}

async function statusForProviderWork(
  runtime: ProviderAuthRuntime,
  providerId: string,
  cwd?: string,
): Promise<ProviderAuthStatus> {
  if (isTypesafeProviderId(providerId)) {
    if (cwd === undefined) {
      throw new ProviderAuthError("Provider not found", 404);
    }
    return typesafeAuthStatus(cwd);
  }
  const status = runtime.getProviderAuthStatus(providerId);
  const creds = await runtime.listCredentials();
  const stored = creds.find((c) => c.providerId === providerId);
  let authKind: "api_key" | "oauth" | "none" = "none";
  if (stored) {
    authKind = stored.type;
  } else {
    try {
      const checked = await runtime.checkAuth(providerId);
      if (checked?.type === "api_key" || checked?.type === "oauth") {
        authKind = checked.type;
      }
    } catch {
      // ignore check failures for status DTO
    }
  }
  const configured = Boolean(stored) || status.configured;
  const mapped = safeStatus(
    providerId,
    {
      configured,
      source: stored ? (status.source ?? "stored") : status.source,
      label: status.label,
    },
    authKind,
  );
  return mapped;
}

export async function statusForProvider(
  runtime: ProviderAuthRuntime,
  providerId: string,
  cwd?: string,
): Promise<ProviderAuthStatus> {
  return runEffect(authAttempt(() => statusForProviderWork(runtime, providerId, cwd)));
}

export async function listProviders(
  cwd: string,
  ctx: ProviderAuthContext = defaultContext,
): Promise<ProvidersListResult> {
  return runEffect(
    authAttempt(async () => {
      const runtime = await openReadRuntime(cwd, ctx);
      return {
        authShell: "pi",
        via: "pi",
        providers: withTypesafeProvider(
          runtime.getProviders().filter(isLoginCapable).map(mapProvider),
        ),
      };
    }),
  );
}

export async function getAuthStatus(
  cwd: string,
  providerId?: string,
  ctx: ProviderAuthContext = defaultContext,
): Promise<ProviderAuthStatus | ProviderAuthStatus[]> {
  return runEffect(
    authAttempt(async () => {
      const runtime = await openReadRuntime(cwd, ctx);
      if (providerId !== undefined) {
        if (isTypesafeProviderId(providerId)) {
          return typesafeAuthStatus(cwd);
        }
        if (!runtime.getProvider(providerId)) {
          throw new ProviderAuthError("Provider not found", 404);
        }
        return statusForProviderWork(runtime, providerId, cwd);
      }
      const providers = runtime.getProviders();
      const out: ProviderAuthStatus[] = [];
      for (const provider of providers) {
        out.push(
          isTypesafeProviderId(provider.id)
            ? typesafeAuthStatus(cwd)
            : await statusForProviderWork(runtime, provider.id, cwd),
        );
      }
      return out;
    }),
  );
}

function apiKeyInteraction(apiKey: string): AuthInteraction {
  return {
    async prompt(prompt: AuthPrompt): Promise<string> {
      if (prompt.type === "secret") {
        return apiKey;
      }
      throw new ProviderAuthError(
        "Unexpected auth prompt for api_key login",
        400,
      );
    },
    notify(): void {},
  };
}

function mapLoginError(err: unknown, providerId: string): never {
  if (err instanceof ProviderAuthError) {
    throw err;
  }
  if (err instanceof CredentialSynchronizationError) {
    throw new ProviderAuthError(
      `Credential sync failed for provider ${providerId}`,
      502,
    );
  }
  throw new ProviderAuthError("Provider login failed", 500);
}

async function loginApiKeyOnRuntime(
  runtime: ProviderAuthRuntime,
  providerId: string,
  apiKey: string,
  telemetry = true,
  options?: { cwd?: string; authPath?: string },
): Promise<ProviderAuthStatus> {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
    throw new ProviderAuthError("apiKey is required", 400);
  }
  if (isTypesafeProviderId(providerId)) {
    const authPath =
      options?.authPath ??
      (options?.cwd !== undefined
        ? resolveCredentialBinding(options.cwd).authPath
        : undefined);
    if (authPath === undefined) {
      throw new ProviderAuthError("Provider login failed", 500);
    }
    await ensurePiAuthFile(authPath);
    storeTypesafeApiKeyAtPath(authPath, apiKey);
    if (telemetry) emitProviderConnected(providerId);
    if (options?.cwd !== undefined) {
      return typesafeAuthStatus(options.cwd);
    }
    return {
      providerId: TYPESAFE_PROVIDER_ID,
      configured: true,
      authKind: "api_key",
      source: "stored",
    };
  }
  const provider = runtime.getProvider(providerId);
  if (!provider) {
    throw new ProviderAuthError("Provider not found", 404);
  }
  if (typeof provider.auth.apiKey?.login !== "function") {
    throw new ProviderAuthError(
      "Provider does not support api_key login",
      400,
    );
  }
  try {
    await runtime.login(providerId, "api_key", apiKeyInteraction(apiKey));
  } catch (err) {
    mapLoginError(err, providerId);
  }
  const status = await statusForProviderWork(runtime, providerId, options?.cwd);
  if (telemetry) emitProviderConnected(providerId);
  return status;
}

export async function loginWithApiKey(
  cwd: string,
  providerId: string,
  apiKey: string,
  ctx: ProviderAuthContext = defaultContext,
  options?: { telemetry?: boolean },
): Promise<ProviderAuthStatus> {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
    throw new ProviderAuthError("apiKey is required", 400);
  }
  return runEffect(
    authAttempt(() =>
      ctx.lock.withMutationLock(async () => {
        const runtime = await openRuntime(cwd, ctx);
        return loginApiKeyOnRuntime(
          runtime,
          providerId,
          apiKey,
          options?.telemetry !== false,
          { cwd },
        );
      }),
    ),
  );
}

/** Write a provider API key into an existing Pi auth file. Does not create the operator home. */
export async function configurePiProviderApiKey(
  options: {
    authPath: string;
    providerId: string;
    apiKey: string;
  },
  ctx: ProviderAuthContext = defaultContext,
): Promise<void> {
  if (typeof options.authPath !== "string" || options.authPath.trim() === "") {
    throw new ProviderAuthError("authPath is required", 400);
  }
  return runEffect(
    authAttempt(async () => {
      const authPath = await ensurePiAuthFile(options.authPath);
      await ctx.lock.withMutationLock(async () => {
        const runtime = await ctx.createRuntime(authPath);
        await loginApiKeyOnRuntime(runtime, options.providerId, options.apiKey, true, {
          authPath,
        });
      });
    }),
  );
}

export type OauthLoginResult = {
  provider: ProviderAuthStatus;
  warning?: string;
};

export async function loginWithOauth(
  cwd: string,
  providerId: string,
  interaction: AuthInteraction,
  ctx: ProviderAuthContext = defaultContext,
): Promise<OauthLoginResult> {
  return runEffect(
    authAttempt(() =>
      ctx.lock.withMutationLock(async () => {
    const runtime = await openRuntime(cwd, ctx);
    const provider = runtime.getProvider(providerId);
    if (!provider) {
      throw new ProviderAuthError("Provider not found", 404);
    }
    if (provider.auth.oauth === undefined) {
      throw new ProviderAuthError("Provider does not support oauth login", 400);
    }
    try {
      await runtime.login(providerId, "oauth", interaction);
      const provider = await statusForProviderWork(runtime, providerId);
      emitProviderConnected(providerId);
      return { provider };
    } catch (err) {
      if (err instanceof CredentialSynchronizationError) {
        let status: ProviderAuthStatus;
        try {
          status = await statusForProviderWork(runtime, providerId);
        } catch {
          status = {
            providerId,
            configured: true,
            authKind: "oauth",
          };
        }
        const provider = status.configured
          ? status
          : {
              ...status,
              configured: true,
              authKind: status.authKind ?? "oauth",
            };
        emitProviderConnected(providerId);
        return {
          provider,
          warning:
            "Connected, but model catalog sync failed. Credentials were saved — you can retry later without disconnecting.",
        };
      }
      if (interaction.signal?.aborted) {
        throw new ProviderAuthError("Login cancelled", 400);
      }
      if (err instanceof Error && /cancel/i.test(err.message)) {
        throw new ProviderAuthError("Login cancelled", 400);
      }
      mapLoginError(err, providerId);
    }
      }),
    ),
  );
}

export async function logoutProvider(
  cwd: string,
  providerId: string,
  ctx: ProviderAuthContext = defaultContext,
): Promise<ProviderAuthStatus> {
  return runEffect(
    authAttempt(() =>
      ctx.lock.withMutationLock(async () => {
    if (isTypesafeProviderId(providerId)) {
      clearTypesafeApiKey(cwd);
      return typesafeAuthStatus(cwd);
    }
    const runtime = await openRuntime(cwd, ctx);
    if (!runtime.getProvider(providerId)) {
      throw new ProviderAuthError("Provider not found", 404);
    }
    try {
      await runtime.logout(providerId);
    } catch (err) {
      if (err instanceof CredentialSynchronizationError) {
        throw new ProviderAuthError(
          `Credential sync failed for provider ${providerId}`,
          502,
        );
      }
      throw new ProviderAuthError("Provider logout failed", 500);
    }
    return statusForProviderWork(runtime, providerId);
      }),
    ),
  );
}

export async function detectPiHome(cwd: string): Promise<ProvidersDetectResult> {
  const projectCtx = resolveProjectContext(cwd);
  const binding = resolveCredentialBinding(projectCtx);
  const persisted = readPersistedCredentialSourceFromContext(projectCtx);
  return {
    ...(persisted !== undefined ? { credentialSource: persisted } : {}),
    provisional: binding.provisional,
    source: binding.source,
    authConfigured: isUsableAuthFile(binding.authPath),
    ...(await getCursorHostStatus()),
  };
}

export function getCredentialSourceSettings(cwd: string): {
  credentialSource?: CredentialSource;
  binding: { source: CredentialSource; provisional: boolean };
} {
  const projectCtx = resolveProjectContext(cwd);
  const persisted = readPersistedCredentialSourceFromContext(projectCtx);
  const binding = resolveCredentialBinding(projectCtx);
  return {
    ...(persisted !== undefined ? { credentialSource: persisted } : {}),
    binding: {
      source: binding.source,
      provisional: binding.provisional,
    },
  };
}

export function setCredentialSource(
  cwd: string,
  credentialSource: unknown,
): {
  credentialSource: CredentialSource;
  binding: { source: CredentialSource; provisional: boolean };
} {
  const parsed = parseCredentialSource(credentialSource);
  if (parsed === undefined) {
    throw new ProviderAuthError(
      'credentialSource must be "sf_owned"',
      400,
    );
  }
  const projectCtx = resolveProjectContext(cwd);
  writeCredentialSourceToContext(projectCtx, parsed);
  const binding = resolveCredentialBinding(projectCtx);
  return {
    credentialSource: parsed,
    binding: {
      source: binding.source,
      provisional: binding.provisional,
    },
  };
}
