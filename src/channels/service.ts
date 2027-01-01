import { Effect } from "effect";
import { z } from "zod";
import { CapabilityDisabledError, isCapabilityDisabledByHost } from "../server/hostCapabilities.js";
import { runEffect } from "../effect/runEffect.js";
import { parseConnectionsYaml } from "./config.js";
import { addConnectionYaml, removeConnectionYaml, toYamlEntry, updateConnectionYaml, type ConnectionPatch } from "./configWriter.js";
import { ConnectionEdits, type ConnectionEdit } from "./connectionEdits.js";
import { CHANNEL_ERROR_INFO } from "./errorInfo.js";
import { ChannelError, type ChannelErrorCode } from "./errors.js";
import { channelProviders, WEBHOOK_CHANNEL_PROVIDERS } from "./providers.js";
import { ChannelHealthMonitor, type ChannelHealthOptions } from "./health.js";
import { createChannelHost, type ChannelHost } from "./host.js";
import { ChannelRegistry, defaultSecretStore, sealed } from "./registry.js";
import { hostConfigStore } from "../config/hostConfigSelection.js";
import { STORE_NAME_PATTERN, type ChannelSecretStore } from "./secretStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { stageChannelLimit } from "./stageChannels.js";
import type { ConnectionHealth, ConnectionSummary, ProviderMeta, ResolvedConnection, SecretRef } from "./types.js";

export type ChannelListing = {
  connections: Array<ConnectionSummary & { health?: ConnectionHealth }>;
  /** Set when `connections.yaml` could not be loaded. The file's content is never included. */
  error?: ChannelErrorCode;
  limits: { channelsPerStage: number };
};

export type ChannelMeta = {
  providers: Array<ProviderMeta & { id: string }>;
  errors: Record<string, { reason: string; hint?: string }>;
};

/** Every read waits for the connections to be loaded. */
export type ChannelService = {
  /** What the console shows about each provider and each error code. Static; needs no secrets. */
  meta(): ChannelMeta;
  list(): Promise<ChannelListing>;
  /** Runs one live check now. Returns undefined when the connection is unknown or disabled. */
  checkNow(id: string): Promise<ConnectionHealth | undefined>;
  /** Checks entered values without saving anything. */
  test(input: unknown): Promise<ConnectionHealth>;
  /** Static check of a pinned recipient for a connection. No network, no secret read. */
  validateTarget(id: string, input: unknown): Promise<{ ok: true } | { ok: false; issues: string[] }>;
  create(input: unknown): Promise<{ id: string; health: ConnectionHealth }>;
  update(id: string, input: unknown): Promise<{ health?: ConnectionHealth }>;
  remove(id: string): Promise<void>;
  stop(): Promise<void>;
  /** The host this service loaded, when connections.yaml loaded. */
  host(): Promise<ChannelHost | undefined>;
  /** The same host without waiting: `open` it before reading its registry. */
  lazyHost(): ChannelHost;
};

const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);
const fieldSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const valueSchema = z.string().min(1).max(8192).regex(/^[^\r\n\0]+$/);
const secretsInput = z.record(fieldSchema, valueSchema);
const createSchema = z.object({
  provider: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  id: idSchema.optional(),
  displayName: z.string().min(1).max(200).optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  secrets: secretsInput.default({}),
  credential: z.union([idSchema, z.object({ id: idSchema.optional(), secrets: secretsInput })]).optional(),
}).strict();
const targetText = z.union([z.string().min(1).max(500), z.number().int()]);
const targetSchema = z.object({
  to: z.union([targetText, z.array(targetText).min(1).max(20)]),
  cc: z.array(targetText).min(1).max(20).optional(),
  template: z.record(z.string(), z.unknown()).optional(),
}).strict().transform(value => ({
  ...value,
  to: Array.isArray(value.to) ? value.to.map(String) : String(value.to),
  ...(value.cc ? { cc: value.cc.map(String) } : {}),
}));
const updateSchema = z.object({
  displayName: z.string().max(200).nullable().optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: secretsInput.optional(),
}).strict();

/** A webhook secret's only use is receiving `/api/agent-inbound/*`, which `public_inbound` refuses. */
function assertWebhookSecretOffered(provider: string, secrets: Record<string, string>): void {
  if (secrets.inboundSecret !== undefined && WEBHOOK_CHANNEL_PROVIDERS.has(provider) && isCapabilityDisabledByHost("public_inbound")) {
    throw new CapabilityDisabledError("public_inbound");
  }
}

const limits = (): ChannelListing["limits"] => ({ channelsPerStage: stageChannelLimit() });
const invalid = (field?: string): ChannelError => new ChannelError("CHANNEL_INVALID_INPUT", false, field ? { field } : undefined);

const asChannelError = (cause: unknown): Error =>
  cause instanceof ChannelError ? cause : cause instanceof Error ? cause : new Error(String(cause));

const tryChannelPromise = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: asChannelError });

const runChannelPromise = <A>(work: () => Promise<A>): Promise<A> => runEffect(tryChannelPromise(work));

const applyConnectionEdit = (connectionEdits: ConnectionEdits, edit: ConnectionEdit) =>
  tryChannelPromise(() => connectionEdits.apply(edit));

/**
 * Host-side read and edit model for the Connections page. A `connections.yaml` that fails to load
 * does not stop the host: the listing reports the error code and stages that use channels fail on
 * their own, while every other stage is unaffected. Edits keep secrets out of the YAML: each value
 * goes to the secret store and the file gets a `store:NAME` reference.
 */
export function startChannelService(
  cwd: string,
  options: Pick<ChannelHealthOptions, "intervalMs" | "timeoutMs"> & {
    owner: OwnerScope;
    secrets?: ChannelSecretStore;
    onReload?: () => void | Promise<void>;
    onStop?: () => Promise<void>;
    /** The host serves one owner whatever project a run is in (`ChannelHost.ownerWide`). */
    ownerWide?: boolean;
  },
): ChannelService {
  const hostOptions = {
    owner: options.owner,
    ...(options.ownerWide ? { ownerWide: true } : {}),
  };
  const store = options.secrets ?? defaultSecretStore(options.owner);
  const candidate = createChannelHost(cwd, { ...hostOptions, secretStore: store });
  let host: ChannelHost | undefined;
  let monitor: ChannelHealthMonitor | undefined;
  let error: ChannelErrorCode | undefined;
  let chain: Promise<unknown> = Promise.resolve();

  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  let stopped = false;
  /** One monitor at a time: the one before is stopped, and none starts once the service stops. */
  const startMonitor = (): void => {
    void monitor?.stop();
    monitor = host && !stopped ? new ChannelHealthMonitor({ registry: host.registry, intervalMs: options.intervalMs, timeoutMs: options.timeoutMs }) : undefined;
    monitor?.start();
  };

  let loading: Promise<void> | undefined;
  /** Callers that arrive while a load runs share it. */
  const load = (): Promise<void> => loading ??= (async () => {
    try {
      host = await candidate.open();
      error = undefined;
    } catch (caught) {
      error = caught instanceof ChannelError ? caught.code : "CHANNEL_INVALID_INPUT";
    }
    startMonitor();
  })().finally(() => { loading = undefined; });

  void load();

  /** Waits for the connections; a load that could not reach them is tried again. */
  const ready = async (): Promise<void> => {
    await loading;
    if (!host && error === "CHANNEL_STORAGE_FAILED") await load();
  };

  const reload = (): Promise<void> => runChannelPromise(async () => {
    await loading;
    await monitor?.stop();
    try {
      // A new read even when nothing loaded yet: a load that began before the edit would answer with the old text.
      await candidate.reload();
    } catch (caught) {
      error = caught instanceof ChannelError ? caught.code : "CHANNEL_INVALID_INPUT";
      monitor = undefined;
      return;
    }
    host = candidate;
    error = undefined;
    startMonitor();
    try { await options.onReload?.(); } catch { /* private hosts keep their previous registry */ }
  });

  const requireHost = (): ChannelHost => {
    if (!host) throw new ChannelError(error ?? "CHANNEL_STORAGE_FAILED");
    return host;
  };

  const config = () => hostConfigStore({ cwd, env: process.env });
  /** Validates the edit against the real provider rules before anything is written. */
  const validate = (text: string): void => {
    const parsed = parseConnectionsYaml(text);
    new ChannelRegistry({ cwd, ...hostOptions, parsed, secretStore: store, providers: requireHost().registry.providerList() });
  };

  const edits = new ConnectionEdits({
    read: () => config().get(options.owner, "connections"),
    write: (text, expected) => config().put(options.owner, "connections", text, { expected }),
    store,
    validate,
  });

  const uniqueId = (base: string, taken: (id: string) => boolean): string => {
    if (!taken(base)) return base;
    for (let n = 2; n < 1000; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
    throw invalid("id");
  };

  const secretRefs = (prefix: string, secrets: Record<string, string>): Record<string, SecretRef> => {
    const refs: Record<string, SecretRef> = {};
    for (const field of Object.keys(secrets)) {
      const name = `${prefix}.${field}`;
      if (!STORE_NAME_PATTERN.test(name)) throw invalid(field);
      refs[field] = `store:${name}`;
    }
    return refs;
  };

  const draft = async (input: z.infer<typeof createSchema>, id: string): Promise<ResolvedConnection> => {
    const registry = requireHost().registry;
    const provider = registry.providerById(input.provider);
    const config = provider.validateConfig(input.config);
    if (!config.ok) throw invalid("config");
    const allowed = new Set([...provider.secrets.required, ...(provider.secrets.optional ?? [])]);
    for (const field of Object.keys(input.secrets)) if (!allowed.has(field)) throw invalid(field);
    for (const field of provider.secrets.required) if (!(field in input.secrets)) throw invalid(field);
    let credential: ResolvedConnection["credential"];
    if (provider.credentialProvider) {
      if (typeof input.credential === "string") credential = await registry.resolveCredential(input.credential);
      else if (input.credential) credential = { id: input.credential.id ?? "draft", provider: provider.credentialProvider, secrets: input.credential.secrets };
      else throw invalid("credential");
    } else if (input.credential) {
      throw invalid("credential");
    }
    return sealed({
      id, scope: registry.scope, provider: input.provider, displayName: input.displayName ?? id,
      config: config.value, secrets: input.secrets, ...(credential ? { credential } : {}),
    } as ResolvedConnection);
  };

  const parseCreate = (input: unknown): z.infer<typeof createSchema> => {
    const parsed = createSchema.safeParse(input);
    if (!parsed.success) throw invalid();
    return parsed.data;
  };

  const checkNowFor = (id: string): Promise<ConnectionHealth | undefined> => runChannelPromise(async () => {
    await ready();
    if (!host || !monitor) return undefined;
    try {
      host.registry.get(id);
    } catch {
      return undefined;
    }
    return monitor.checkNow(id);
  });

  return {
    meta() {
      const providers = host ? host.registry.providerList() : channelProviders();
      return {
        providers: providers.map(provider => ({ id: provider.id, ...provider.meta })),
        errors: Object.fromEntries(Object.entries(CHANNEL_ERROR_INFO).map(([code, info]) => [code, { reason: info.reason, ...(info.hint ? { hint: info.hint } : {}) }])),
      };
    },

    async list() {
      await ready();
      if (!host) return { connections: [], ...(error ? { error } : {}), limits: limits() };
      const health = monitor?.snapshot() ?? {};
      return {
        connections: host.registry.list().map(summary => ({ ...summary, ...(health[summary.id] ? { health: health[summary.id] } : {}) })),
        ...(error ? { error } : {}),
        limits: limits(),
      };
    },

    checkNow(id) {
      return checkNowFor(id);
    },

    async validateTarget(id, input) {
      await ready();
      const parsed = targetSchema.safeParse(input);
      if (!parsed.success) return { ok: false, issues: ["target"] };
      const provider = requireHost().registry.providerFor(id);
      const result = provider.validateTarget(parsed.data);
      return result.ok ? { ok: true } : { ok: false, issues: result.issues };
    },

    test(input) {
      return runChannelPromise(async () => {
        await ready();
        const parsed = parseCreate(input);
        const connection = await draft(parsed, parsed.id ?? "draft");
        const provider = requireHost().registry.providerById(parsed.provider);
        const checkedAt = new Date().toISOString();
        try {
          return await provider.check(connection, AbortSignal.timeout(10000));
        } catch (caught) {
          const failure = caught instanceof ChannelError ? caught : new ChannelError("CHANNEL_CONNECTION_FAILED", true);
          return { state: "failed", checkedAt, error: { code: failure.code, retryable: failure.retryable } };
        }
      });
    },

    create(input) {
      return serialized(() => runChannelPromise(async () => {
        await ready();
        const parsed = parseCreate(input);
        assertWebhookSecretOffered(parsed.provider, parsed.secrets);
        const registry = requireHost().registry;
        const provider = registry.providerById(parsed.provider);
        const id = parsed.id ?? uniqueId(parsed.provider, candidate => registry.hasConnection(candidate));
        if (registry.hasConnection(id)) throw new ChannelError("CHANNEL_OPERATION_CONFLICT", false, { connectionId: id });
        await draft(parsed, id);

        const secrets: Record<string, string> = {};
        let credentialYaml: { id: string; provider: string; secrets: Record<string, string> } | undefined;
        let credentialId: string | undefined;
        if (provider.credentialProvider) {
          if (typeof parsed.credential === "string") {
            credentialId = parsed.credential;
          } else if (parsed.credential) {
            credentialId = parsed.credential.id ?? uniqueId(`${provider.credentialProvider}-main`, candidate => registry.hasCredential(candidate));
            credentialYaml = { id: credentialId, provider: provider.credentialProvider, secrets: secretRefs(`credential.${credentialId}`, parsed.credential.secrets) };
            for (const [field, value] of Object.entries(parsed.credential.secrets)) secrets[`credential.${credentialId}.${field}`] = value;
          }
        }
        const refs = secretRefs(`connection.${id}`, parsed.secrets);
        for (const [field, value] of Object.entries(parsed.secrets)) secrets[`connection.${id}.${field}`] = value;
        const entry = toYamlEntry({
          id, provider: parsed.provider, enabled: true, config: parsed.config, secrets: refs,
          ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
          ...(credentialId ? { credential: credentialId } : {}),
        });
        await runEffect(applyConnectionEdit(edits, { secrets, rewrite: text => ({ text: addConnectionYaml(text, entry, credentialYaml) }) }));
        await reload();
        const health = (await checkNowFor(id)) ?? { state: "failed" as const, checkedAt: new Date().toISOString(), error: { code: "CHANNEL_CONNECTION_FAILED" as const, retryable: true } };
        return { id, health };
      }));
    },

    update(id, input) {
      return serialized(() => runChannelPromise(async () => {
        await ready();
        const parsed = updateSchema.safeParse(input);
        if (!parsed.success) throw invalid();
        const registry = requireHost().registry;
        const current = registry.get(id, false);
        const provider = registry.providerById(current.provider);
        const patch: ConnectionPatch = {};
        if (parsed.data.displayName !== undefined) patch.displayName = parsed.data.displayName;
        if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled;
        if (parsed.data.config !== undefined) {
          const config = provider.validateConfig(parsed.data.config);
          if (!config.ok) throw invalid("config");
          patch.config = parsed.data.config;
        }
        const allowed = new Set([...provider.secrets.required, ...(provider.secrets.optional ?? [])]);
        const secrets = parsed.data.secrets ?? {};
        for (const field of Object.keys(secrets)) if (!allowed.has(field)) throw invalid(field);
        assertWebhookSecretOffered(current.provider, secrets);
        const refs = secretRefs(`connection.${id}`, secrets);
        if (Object.keys(refs).length) patch.secrets = refs;
        await runEffect(applyConnectionEdit(edits, {
          secrets: Object.fromEntries(Object.entries(secrets).map(([field, value]) => [`connection.${id}.${field}`, value])),
          rewrite: text => ({ text: updateConnectionYaml(text, id, patch) }),
        }));
        await reload();
        const enabled = parsed.data.enabled ?? current.enabled;
        return enabled ? { health: await checkNowFor(id) } : {};
      }));
    },

    remove(id) {
      return serialized(() => runChannelPromise(async () => {
        await ready();
        requireHost().registry.get(id, false);
        await runEffect(applyConnectionEdit(edits, {
          rewrite: text => {
            const removed = removeConnectionYaml(text, id);
            return {
              text: removed.text,
              dropSecretPrefixes: [`connection.${id}.`, ...(removed.removedCredential ? [`credential.${removed.removedCredential}.`] : [])],
            };
          },
        }));
        await reload();
      }));
    },

    stop() {
      return serialized(() => runChannelPromise(async () => {
        stopped = true;
        await loading;
        await monitor?.stop();
        if (host) await host.stop();
        await options.onStop?.();
      }));
    },

    async host() {
      await ready();
      return host;
    },

    lazyHost() {
      return candidate;
    },
  };
}
