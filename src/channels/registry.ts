import { isConfinedOwner } from "../owner/context.js";
import path from "node:path";
import { inspect } from "node:util";
import { loadConnectionsFile, parseStoredConnections, type ConnectionsFile } from "./config.js";
import { ChannelError } from "./errors.js";
import { channelProviders } from "./providers.js";
import { resolveSecrets } from "./secrets.js";
import { ChannelSecretStore, type SecretReader } from "./secretStore.js";
import { CONNECTIONS_FILE_NAME, localConnectionsFile, ownerConnectionsFile } from "../config/fileHostConfigStore.js";
import { hostConfigStore, hostConfigStoreInjected } from "../config/hostConfigSelection.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { hostSecretSource } from "../secrets/hostSecretSource.js";
import type { SecretSource } from "../secrets/secretSource.js";
import type {
  AnyChannelProvider, ConnectionEntry, ConnectionSummary, CredentialEntry,
  ResolvedConnection, ResolvedCredential,
} from "./types.js";

export { CONNECTIONS_FILE_NAME, ownerConnectionsFile };

/** True when `owner` reads the Host's connections file and environment: the local owner. */
export function readsHostConnections(owner: OwnerScope | undefined): boolean {
  return owner === undefined || sameOwner(owner, LOCAL_OWNER);
}

/**
 * Where connections live on a Host that keeps them in files. Connections are host-level, like provider credentials, so
 * the default is `$STAGEFLOW_HOME/connections.yaml`. A `connections.yaml` in the project root takes precedence when
 * it exists (CI and checked-in setups), and `STAGEFLOW_CONNECTIONS_FILE` overrides both. That is the
 * local owner's file; any other `owner` of an embedded Host has its own (`ownerConnectionsFile`).
 */
export function connectionsFilePath(cwd: string, env: NodeJS.ProcessEnv = process.env, owner?: OwnerScope): string {
  return readsHostConnections(owner) ? localConnectionsFile(cwd, env) : ownerConnectionsFile(owner!, env);
}

export function defaultSecretStore(owner: OwnerScope): ChannelSecretStore {
  return new ChannelSecretStore(hostSecretSource(), owner);
}

export type ChannelRegistryOptions = {
  cwd: string;
  providers?: readonly AnyChannelProvider[];
  /**
   * Where `env:` references are read. Only the local owner reads them: any other owner's registry gets an empty
   * environment, so its connections never reach the Host's own tokens.
   */
  env?: NodeJS.ProcessEnv;
  /** Whose connections and secrets this registry reads. Chosen by the entry point. */
  owner: OwnerScope;
  /** Workspace path. Locates the send ledger. Not the owner; see `owner`. */
  scope?: string;
  /** A file to read in place of the Host's configuration. Not read when the Host has a config store. */
  file?: string;
  /** Already parsed content, used to validate an edit before it is written. */
  parsed?: ConnectionsFile;
  secretStore?: SecretReader;
  /** Where `store:` references are read when no `secretStore` is given. Defaults to the Host's source (`hostSecretSource`). */
  secretSource?: SecretSource;
};

type LoadedConnection = ConnectionEntry & { config: unknown; displayName: string };

/** The owner's connections as the Host keeps them now: `parsed`, else `file`, else the config store. */
async function readConnections(options: ChannelRegistryOptions): Promise<ConnectionsFile> {
  if (options.parsed) return options.parsed;
  if (options.file !== undefined && !hostConfigStoreInjected()) return loadConnectionsFile(options.file);
  let text: string | undefined;
  try {
    text = await hostConfigStore({ cwd: options.cwd, env: options.env ?? process.env }).get(options.owner, "connections");
  } catch {
    throw new ChannelError("CHANNEL_STORAGE_FAILED");
  }
  return text === undefined ? { credentials: [], connections: [] } : parseStoredConnections(text);
}

/** Host-owned, read-only view of `connections.yaml`. Reads return copies. Build one with `ChannelRegistry.open`. */
export class ChannelRegistry {
  readonly owner: OwnerScope;
  readonly scope: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly secretStore: SecretReader;
  private readonly providers = new Map<string, AnyChannelProvider>();
  private readonly credentials = new Map<string, CredentialEntry>();
  private readonly connections = new Map<string, LoadedConnection>();

  static async open(options: ChannelRegistryOptions): Promise<ChannelRegistry> {
    return new ChannelRegistry({ ...options, parsed: await readConnections(options) });
  }

  constructor(options: ChannelRegistryOptions & { parsed: ConnectionsFile }) {
    this.owner = options.owner;
    this.scope = options.scope ?? path.resolve(options.cwd);
    const hostEnv = options.env ?? process.env;
    this.env = readsHostConnections(this.owner) && !isConfinedOwner(this.owner) ? hostEnv : {};
    for (const provider of options.providers ?? channelProviders()) this.providers.set(provider.id, provider);
    this.secretStore = options.secretStore ?? new ChannelSecretStore(options.secretSource ?? hostSecretSource(), this.owner);
    for (const credential of options.parsed.credentials) this.addCredential(credential);
    for (const entry of options.parsed.connections) this.addConnection(entry);
  }

  list(): ConnectionSummary[] {
    return [...this.connections.values()].map(entry => this.summarize(entry));
  }

  private summarize(loaded: LoadedConnection): ConnectionSummary {
    const identity = this.providers.get(loaded.provider)?.describe?.(loaded.config)?.identity;
    return {
      id: loaded.id, scope: this.scope, provider: loaded.provider, displayName: loaded.displayName,
      enabled: loaded.enabled, ...(identity ? { identity } : {}),
      ...(loaded.credential ? { credential: loaded.credential } : {}),
      secrets: Object.fromEntries(Object.entries(loaded.secrets).map(([field, ref]) => [field, ref.startsWith("store:") ? "store" : "env"])) as Record<string, "env" | "store">,
    };
  }

  get(id: string, requireEnabled = true): ConnectionSummary {
    return this.summarize(this.entry(id, requireEnabled));
  }

  providerById(providerId: string): AnyChannelProvider {
    return this.requireProvider(providerId);
  }

  /** Environment variable names that connections and credentials point at with `env:` references. */
  envSecretNames(): string[] {
    const names = new Set<string>();
    for (const entry of [...this.credentials.values(), ...this.connections.values()]) {
      for (const ref of Object.values(entry.secrets)) if (ref.startsWith("env:")) names.add(ref.slice("env:".length));
    }
    return [...names];
  }

  providerList(): AnyChannelProvider[] {
    return [...this.providers.values()];
  }

  hasCredential(id: string): boolean {
    return this.credentials.has(id);
  }

  /** Resolves a shared credential by id, for providers that reference one. */
  async resolveCredential(id: string): Promise<ResolvedCredential> {
    const entry = this.credentials.get(id);
    if (!entry) throw new ChannelError("CHANNEL_INVALID_INPUT", false, { field: "credential" });
    return { id: entry.id, provider: entry.provider, secrets: await resolveSecrets(entry.secrets, this.env, `credential:${entry.id}`, this.secretStore) };
  }

  hasConnection(id: string): boolean {
    return this.connections.has(id);
  }

  providerFor(id: string): AnyChannelProvider {
    return this.requireProvider(this.entry(id, false).provider);
  }

  validateTarget(id: string, target: unknown): unknown {
    const result = this.providerFor(id).validateTarget(target);
    if (!result.ok) throw new ChannelError("CHANNEL_TARGET_INVALID", false, { connectionId: id });
    return result.value;
  }

  /** Reads secrets from the environment or the secret source at call time. Values are never cached on the registry. */
  async resolve(id: string, requireEnabled = true): Promise<ResolvedConnection> {
    const entry = this.entry(id, requireEnabled);
    const secrets = await resolveSecrets(entry.secrets, this.env, entry.id, this.secretStore);
    const credentialEntry = entry.credential ? this.credentials.get(entry.credential) : undefined;
    const credential: ResolvedCredential | undefined = credentialEntry && {
      id: credentialEntry.id,
      provider: credentialEntry.provider,
      secrets: await resolveSecrets(credentialEntry.secrets, this.env, `credential:${credentialEntry.id}`, this.secretStore),
    };
    return sealed({
      id: entry.id, scope: this.scope, provider: entry.provider, displayName: entry.displayName,
      config: structuredClone(entry.config), secrets, ...(credential ? { credential } : {}),
    });
  }

  private entry(id: string, requireEnabled: boolean): LoadedConnection {
    const entry = this.connections.get(id);
    if (!entry) throw new ChannelError("CHANNEL_NOT_FOUND", false, { connectionId: id });
    if (requireEnabled && !entry.enabled) throw new ChannelError("CHANNEL_DISABLED", false, { connectionId: id });
    return entry;
  }

  private requireProvider(id: string): AnyChannelProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new ChannelError("CHANNEL_PROVIDER_UNSUPPORTED");
    return provider;
  }

  private addCredential(entry: CredentialEntry): void {
    this.credentials.set(entry.id, entry);
  }

  private addConnection(entry: ConnectionEntry): void {
    const provider = this.providers.get(entry.provider);
    if (!provider) throw new ChannelError("CHANNEL_PROVIDER_UNSUPPORTED", false, { connectionId: entry.id });
    const config = provider.validateConfig(entry.config);
    if (!config.ok) throw new ChannelError("CHANNEL_INVALID_INPUT", false, { connectionId: entry.id, field: "config" });
    this.checkSecretNames(provider, entry);
    this.checkCredential(provider, entry);
    this.connections.set(entry.id, {
      ...entry, config: config.value, displayName: entry.displayName ?? entry.id,
    });
  }

  private checkSecretNames(provider: AnyChannelProvider, entry: ConnectionEntry): void {
    const allowed = new Set([...provider.secrets.required, ...(provider.secrets.optional ?? [])]);
    for (const name of Object.keys(entry.secrets)) {
      if (!allowed.has(name)) throw new ChannelError("CHANNEL_INVALID_INPUT", false, { connectionId: entry.id, field: name });
    }
    for (const name of provider.secrets.required) {
      if (!(name in entry.secrets)) throw new ChannelError("CHANNEL_INVALID_INPUT", false, { connectionId: entry.id, field: name });
    }
  }

  private checkCredential(provider: AnyChannelProvider, entry: ConnectionEntry): void {
    if (!provider.credentialProvider) {
      if (entry.credential) throw new ChannelError("CHANNEL_INVALID_INPUT", false, { connectionId: entry.id, field: "credential" });
      return;
    }
    const credential = entry.credential ? this.credentials.get(entry.credential) : undefined;
    if (!credential || credential.provider !== provider.credentialProvider) {
      throw new ChannelError("CHANNEL_INVALID_INPUT", false, { connectionId: entry.id, field: "credential" });
    }
  }
}

export function sealed<T extends ResolvedConnection>(value: T): T {
  const { secrets, credential, ...visible } = value;
  const out = { ...visible } as Record<string, unknown>;
  Object.defineProperty(out, "secrets", { value: secrets, enumerable: false });
  if (credential) {
    const { secrets: credentialSecrets, ...credentialVisible } = credential;
    const sealedCredential: Record<string, unknown> = { ...credentialVisible };
    Object.defineProperty(sealedCredential, "secrets", { value: credentialSecrets, enumerable: false });
    Object.defineProperty(out, "credential", { value: sealedCredential, enumerable: false });
  }
  Object.defineProperty(out, "toJSON", { value: () => visible, enumerable: false });
  Object.defineProperty(out, inspect.custom, { value: () => ({ ...visible, secrets: "[redacted]" }), enumerable: false });
  return out as T;
}
