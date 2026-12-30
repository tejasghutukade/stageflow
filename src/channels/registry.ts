import { existsSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { loadConnectionsFile, type ConnectionsFile } from "./config.js";
import { ChannelError } from "./errors.js";
import { channelProviders } from "./providers.js";
import { resolveSecrets } from "./secrets.js";
import { ChannelSecretStore, type SecretReader } from "./secretStore.js";
import { globalCredentialRoot, globalStageflowHome } from "../project/globalHome.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { createFileSecretSource, ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import type { SecretSource } from "../secrets/secretSource.js";
import type {
  AnyChannelProvider, ConnectionEntry, ConnectionSummary, CredentialEntry,
  ResolvedConnection, ResolvedCredential,
} from "./types.js";

export const CONNECTIONS_FILE_NAME = "connections.yaml";

function hostConnectionsFile(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.STAGEFLOW_HOME?.trim() || (env === process.env ? globalStageflowHome() : undefined);
  return home ? path.join(path.resolve(home), CONNECTIONS_FILE_NAME) : undefined;
}

/** True when `owner` reads the Host's connections file and environment: the local owner. */
export function readsHostConnections(owner: OwnerScope | undefined): boolean {
  return owner === undefined || sameOwner(owner, LOCAL_OWNER);
}

/**
 * The connections file of an owner other than the local owner: `$STAGEFLOW_HOME/owners/<digest of the owner id>/`.
 * One file for all its projects; no project file or `STAGEFLOW_CONNECTIONS_FILE` stands in for it.
 */
export function ownerConnectionsFile(owner: OwnerScope, env: NodeJS.ProcessEnv = process.env): string {
  const home = env.STAGEFLOW_HOME?.trim() || globalStageflowHome();
  return path.join(path.resolve(home), "owners", ownerSecretsDirName(owner), CONNECTIONS_FILE_NAME);
}

/**
 * Where connections live. Connections are host-level, like provider credentials, so the default is
 * `$STAGEFLOW_HOME/connections.yaml`. A `connections.yaml` in the project root takes precedence when
 * it exists (CI and checked-in setups), and `STAGEFLOW_CONNECTIONS_FILE` overrides both. That is the
 * local owner's file; any other `owner` of an embedded Host has its own (`ownerConnectionsFile`).
 */
export function connectionsFilePath(cwd: string, env: NodeJS.ProcessEnv = process.env, owner?: OwnerScope): string {
  if (!readsHostConnections(owner)) return ownerConnectionsFile(owner!, env);
  const override = env.STAGEFLOW_CONNECTIONS_FILE?.trim();
  if (override) return path.isAbsolute(override) ? path.resolve(override) : path.resolve(cwd, override);
  const project = path.join(path.resolve(cwd), CONNECTIONS_FILE_NAME);
  if (existsSync(project)) return project;
  return hostConnectionsFile(env) ?? project;
}

export function defaultSecretSource(): SecretSource {
  return createFileSecretSource({
    credentialRoot: globalCredentialRoot(),
    home: globalStageflowHome(),
  });
}

export function defaultSecretStore(owner: OwnerScope): ChannelSecretStore {
  return new ChannelSecretStore(defaultSecretSource(), owner);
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
  file?: string;
  /** Already parsed content, used to validate an edit before it is written. */
  parsed?: ConnectionsFile;
  secretStore?: SecretReader;
  /** Where `store:` references are read when no `secretStore` is given. Defaults to the credential files. */
  secretSource?: SecretSource;
};

type LoadedConnection = ConnectionEntry & { config: unknown; displayName: string };

/** Host-owned, read-only view of `connections.yaml`. Reads return copies. */
export class ChannelRegistry {
  readonly owner: OwnerScope;
  readonly scope: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly secretStore: SecretReader;
  private readonly providers = new Map<string, AnyChannelProvider>();
  private readonly credentials = new Map<string, CredentialEntry>();
  private readonly connections = new Map<string, LoadedConnection>();

  constructor(options: ChannelRegistryOptions) {
    this.owner = options.owner;
    this.scope = options.scope ?? path.resolve(options.cwd);
    const hostEnv = options.env ?? process.env;
    this.env = readsHostConnections(this.owner) ? hostEnv : {};
    for (const provider of options.providers ?? channelProviders()) this.providers.set(provider.id, provider);
    this.secretStore = options.secretStore ?? new ChannelSecretStore(options.secretSource ?? defaultSecretSource(), this.owner);
    const file = options.parsed ?? loadConnectionsFile(options.file ?? connectionsFilePath(options.cwd, hostEnv, this.owner));
    for (const credential of file.credentials) this.addCredential(credential);
    for (const entry of file.connections) this.addConnection(entry);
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
