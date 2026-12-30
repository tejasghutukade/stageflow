import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SignJWT, exportJWK, generateKeyPair, importJWK, jwtVerify, type JWK } from "jose";
import { z } from "zod";
import { Effect, Semaphore } from "effect";
import { ChannelSecretStore } from "../channels/secretStore.js";
import { toUntypedFailure } from "../effect/errorTag.js";
import { runEffect } from "../effect/runEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { createFileSecretSource } from "../secrets/fileSecretSource.js";
import type { SecretChange, SecretSource } from "../secrets/secretSource.js";
import { ConsumerAuthorization } from "./authorization.js";
import { createCerbosAuthorizationEngine } from "./cerbos.js";
import { createCustomerApiAdapter, type CustomerDataAdapter } from "./customerApi.js";
import { DEFAULT_RESOURCE_TYPES, parseResourceTypes, type ResourceTypeDefinition } from "./resourceContract.js";
import { createScopeAuthorizationEngine, previewAuthority } from "./scope.js";
import { SqliteIdentityStore } from "../runstore/sqlite/identityStore.js";
import type { IdentityAccess, IdentityStorePort } from "./storePort.js";
import { identityAwait, type IdentityFailure } from "./identityEffect.js";
import { ConsumerAccessError, type AuthorizationEngine, type OwnedResource } from "./types.js";

export const POLICY_REVISION = "consumer_v1";
const SETTINGS_VERSION = 1;
const CREDENTIAL_SECRET = "identity-orders-credential";
const SIGNING_SECRET = "identity-orders-signing-key";
const CONTEXT_TYP = "stageflow-order-context+jwt";

const settingsSchema = z.strictObject({
  version: z.literal(SETTINGS_VERSION),
  enabled: z.boolean(),
  engine: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("scope") }),
    z.strictObject({ kind: z.literal("cerbos"), endpoint: z.string().min(1).max(2048) }),
  ]),
  orders: z.strictObject({
    endpoint: z.string().min(1).max(2048),
    audience: z.string().min(1).max(256),
  }).optional(),
  resources: z.array(z.unknown()).optional(),
});
type Settings = z.infer<typeof settingsSchema>;

/** Managed consumer identity settings: whether it is on, the policy engine, the order API address. No secret. */
export type IdentitySettings = Settings;

/** Reads and checks saved settings; undefined for anything that is not a valid settings document. */
export function parseIdentitySettings(value: unknown): IdentitySettings | undefined {
  const parsed = settingsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Where each owner's managed identity settings are kept. A Host whose disk does not outlive it passes its own
 * (`createHost({ stores: { identity } })`); `defineIdentitySettingsStoreConformance` checks one.
 */
export interface IdentitySettingsStore {
  get(owner: OwnerScope): Promise<IdentitySettings | undefined>;
  put(owner: OwnerScope, settings: IdentitySettings): Promise<void>;
}

/** Identity settings in memory, per owner. */
export class MemoryIdentitySettingsStore implements IdentitySettingsStore {
  private readonly rows = new Map<string, IdentitySettings>();

  async get(owner: OwnerScope): Promise<IdentitySettings | undefined> {
    const found = this.rows.get(owner.id);
    return found ? structuredClone(found) : undefined;
  }

  async put(owner: OwnerScope, settings: IdentitySettings): Promise<void> {
    const parsed = parseIdentitySettings(settings);
    if (!parsed) throw new ConsumerAccessError("identity.setup_required");
    this.rows.set(owner.id, structuredClone(parsed));
  }
}

export type IdentityEngineChoice = Settings["engine"];

export type OrdersSetupInput = { endpoint: string; audience: string; credential?: string };

export type IdentitySetupStatus = {
  mode: "managed" | "embedded";
  enabled: boolean;
  workspaceId: string;
  allowLoopback: boolean;
  engine: IdentityEngineChoice;
  orders: {
    configured: boolean;
    endpoint: string | null;
    audience: string | null;
    hasCredential: boolean;
    signingKey: { keyId: string; publicJwk: JWK } | null;
  };
};

export type EngineTestResult = { ok: boolean; allowsOwn: boolean; deniesOther: boolean; reason: "ok" | "unreachable" | "too_broad" };
export type OrdersTestResult =
  | { ok: true; signingVerified: boolean; ownership: { version: string; assignedAccounts: number } }
  | { ok: false; reason: "not_configured" | "no_credential" | "no_signing_key" | "failed" };

export type ConsumerIdentityRuntimeOptions = {
  /** Whose identity rows and secrets this runtime keeps. */
  owner: OwnerScope;
  /** `$STAGEFLOW_HOME`. Settings and the identity database live under `identity/`. */
  homeDir: string;
  /** Where the order API credential and the signing key live (`identity` namespace). Wins over `secretsFile`. */
  secretSource?: SecretSource;
  /** Owner-only file for the same secrets when no `secretSource` is given; its folder becomes the credential root. */
  secretsFile?: string;
  workspaceId?: string;
  allowLoopback?: boolean;
  fetch?: typeof fetch;
  /** The identity database. Default: SQLite at `<homeDir>/identity/consumer-identity.db`. An injected one is not closed. */
  store?: IdentityStorePort;
  /**
   * Where the settings are saved. Default: `<homeDir>/identity/settings.json`. With one given, `init(settings)` takes
   * the settings it holds, and every change is written through it (`flush` waits for the write).
   */
  settingsStore?: IdentitySettingsStore;
};

function atomicWrite(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
  chmodSync(file, 0o600);
}

async function newSigningKey(): Promise<string> {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = await exportJWK(privateKey);
  return JSON.stringify({ ...jwk, kid: `ctx-${randomUUID().slice(0, 8)}`, alg: "ES256" });
}

function setupRequired(): never {
  throw new ConsumerAccessError("identity.setup_required");
}

/**
 * Host-managed consumer identity. The Host creates the store, picks the policy engine and holds the order API
 * settings, so an operator can switch identity on from the console. One stable `ConsumerAuthorization` is built
 * when identity is enabled; the engine and the order adapter behind it are swapped in place, so a change takes
 * effect without a restart and running conversations keep one authority object.
 */
export class ConsumerIdentityRuntime {
  readonly workspaceId: string;
  private readonly owner: OwnerScope;
  private readonly dir: string;
  private readonly settingsFile: string;
  private readonly secrets: ChannelSecretStore;
  private readonly allowLoopback: boolean;
  private readonly fetcher: typeof fetch | undefined;
  private settings: Settings = { version: SETTINGS_VERSION, enabled: false, engine: { kind: "scope" } };
  private store: IdentityStorePort | undefined;
  private authorization: ConsumerAuthorization | undefined;
  private engine: AuthorizationEngine = createScopeAuthorizationEngine();
  private orders: CustomerDataAdapter | undefined;
  private resourceTypes: ResourceTypeDefinition[] = DEFAULT_RESOURCE_TYPES;
  private readonly injectedStore: IdentityStorePort | undefined;
  private readonly settingsStore: IdentitySettingsStore | undefined;
  private writes: Promise<void> = Promise.resolve();
  private writeError: unknown;
  private readonly changes = Semaphore.makeUnsafe(1);

  constructor(options: ConsumerIdentityRuntimeOptions) {
    this.owner = options.owner;
    this.injectedStore = options.store;
    this.settingsStore = options.settingsStore;
    this.workspaceId = options.workspaceId?.trim() || "local";
    this.dir = path.join(options.homeDir, "identity");
    this.settingsFile = path.join(this.dir, "settings.json");
    if (!options.secretSource && !options.secretsFile) throw new Error("ConsumerIdentityRuntime needs a secretSource or a secretsFile");
    this.secrets = new ChannelSecretStore(
      options.secretSource ??
        createFileSecretSource({ credentialRoot: path.dirname(options.secretsFile!), home: options.homeDir }),
      this.owner,
      "identity",
    );
    this.allowLoopback = options.allowLoopback === true;
    this.fetcher = options.fetch;
  }

  /**
   * Load saved settings and reopen the store when identity was enabled before the restart. With a settings store,
   * pass the settings it holds (`undefined`: none saved yet).
   */
  init(saved?: IdentitySettings): void {
    let parsed: Settings;
    if (this.settingsStore) {
      if (saved === undefined) return;
      parsed = saved;
    } else {
      if (!existsSync(this.settingsFile)) return;
      try {
        parsed = settingsSchema.parse(JSON.parse(readFileSync(this.settingsFile, "utf8")));
      } catch {
        return;
      }
    }
    this.settings = parsed;
    if (parsed.enabled) {
      try {
        this.open();
      } catch {
        this.settings = { ...parsed, enabled: false };
      }
    }
  }

  current(): ConsumerAuthorization | undefined {
    return this.settings.enabled ? this.authorization : undefined;
  }

  async status(): Promise<IdentitySetupStatus> {
    const orders = this.settings.orders;
    return {
      mode: "managed",
      enabled: this.settings.enabled,
      workspaceId: this.workspaceId,
      allowLoopback: this.allowLoopback,
      engine: this.settings.engine,
      orders: {
        configured: Boolean(orders),
        endpoint: orders?.endpoint ?? null,
        audience: orders?.audience ?? null,
        hasCredential: await this.secrets.has(CREDENTIAL_SECRET),
        signingKey: await this.publicSigningKey(),
      },
    };
  }

  /** One setup change at a time, so a clear, a rotation or a second setup never runs between another's steps. */
  private change(work: () => Promise<void>): Promise<IdentitySetupStatus> {
    return runEffect(
      this.changes.withPermits(1)(
        Effect.tryPromise({
          try: async () => {
            await work();
            return this.status();
          },
          catch: (cause): IdentityFailure => toUntypedFailure(cause),
        }),
      ),
    );
  }

  enable(): Promise<IdentitySetupStatus> {
    return this.change(async () => {
      if (this.settings.enabled) return;
      this.open();
      this.save({ ...this.settings, enabled: true });
    });
  }

  disable(): Promise<IdentitySetupStatus> {
    return this.change(async () => {
      if (!this.settings.enabled) return;
      this.save({ ...this.settings, enabled: false });
      this.close();
    });
  }

  setEngine(choice: IdentityEngineChoice): Promise<IdentitySetupStatus> {
    return this.change(async () => {
      this.requireEnabled();
      this.engine = this.buildEngine(choice);
      this.save({ ...this.settings, engine: choice });
    });
  }

  testEngine(): Promise<EngineTestResult> {
    return identityAwait(() => this.testEngineWork());
  }

  private async testEngineWork(): Promise<EngineTestResult> {
    this.requireEnabled();
    const now = Date.now();
    const signal = AbortSignal.timeout(3_000);
    const order = (id: string, owner: string): OwnedResource => ({
      id, workspaceId: this.workspaceId, ownerAccountId: owner, assignedAccountIds: [], version: "1",
    });
    const check = (resource: OwnedResource) => this.engine.check({
      authority: previewAuthority(this.workspaceId, "engine-test-account", "own", null, now),
      action: "order:read", resource, policyRevision: POLICY_REVISION,
    }, signal).catch(() => false);
    const allowsOwn = await check(order("engine-test-own", "engine-test-account"));
    const allowsOther = await check(order("engine-test-other", "engine-test-someone-else"));
    if (!allowsOwn) return { ok: false, allowsOwn, deniesOther: !allowsOther, reason: "unreachable" };
    if (allowsOther) return { ok: false, allowsOwn, deniesOther: false, reason: "too_broad" };
    return { ok: true, allowsOwn, deniesOther: true, reason: "ok" };
  }

  setOrders(input: OrdersSetupInput): Promise<IdentitySetupStatus> {
    return this.change(() => this.setOrdersWork(input));
  }

  private async setOrdersWork(input: OrdersSetupInput): Promise<void> {
    this.requireEnabled();
    const endpoint = input.endpoint.trim();
    const audience = input.audience.trim();
    if (!endpoint || !audience || audience.length > 256) setupRequired();
    try {
      createCustomerApiAdapter({
        endpoint, audience, credential: async () => "x", signContext: async () => "x", allowLoopback: this.allowLoopback,
        resourceTypes: this.effectiveResourceTypes(),
      });
    } catch {
      setupRequired();
    }
    const credential = input.credential;
    if (credential !== undefined) {
      if (credential.length === 0 || credential.length > 4096 || /[\r\n\0]/.test(credential)) setupRequired();
    } else if (!(await this.secrets.has(CREDENTIAL_SECRET))) {
      setupRequired();
    }
    const changes: SecretChange[] = [];
    if (credential !== undefined) changes.push({ name: CREDENTIAL_SECRET, value: credential });
    if (!(await this.secrets.has(SIGNING_SECRET))) changes.push({ name: SIGNING_SECRET, value: await newSigningKey() });
    await this.changeOrders(changes, { ...this.settings, orders: { endpoint, audience } });
  }

  clearOrders(): Promise<IdentitySetupStatus> {
    return this.change(async () => {
      this.requireEnabled();
      const { orders: _removed, ...rest } = this.settings;
      await this.changeOrders([{ name: CREDENTIAL_SECRET, value: null }, { name: SIGNING_SECRET, value: null }], rest);
    });
  }

  /**
   * Changes the order API secrets and settings together, so a credential is never paired with another's address:
   * not by a call in flight (`buildOrders`), and not by a restart part way. When the address changes, the settings
   * are saved without one before the secrets change, and get the new one after. On failure both are put back; if the
   * secrets cannot be, the order API stays unconfigured.
   */
  private async changeOrders(changes: SecretChange[], next: Settings): Promise<void> {
    const before = await Promise.all(changes.map(async ({ name }) => ({ name, value: (await this.secrets.get(name)) ?? null })));
    const settings = this.settings;
    const { orders, ...withdrawn } = settings;
    const moves = orders !== undefined && (orders.endpoint !== next.orders?.endpoint || orders.audience !== next.orders.audience);
    this.orders = undefined;
    try {
      if (moves) await this.persist(withdrawn);
      await this.secrets.setMany(changes);
      await this.persist(next);
    } catch (error) {
      // A save that reported failure may have landed, so the new address goes before the old secrets come back.
      if (moves) await this.persist(withdrawn).catch(() => undefined);
      const undone: Settings = (await this.putBack(before)) || !moves ? settings : withdrawn;
      await this.persist(undone).catch(() => undefined);
      this.settings = undone;
      this.orders = undone.orders ? this.buildOrders() : undefined;
      throw error;
    }
    this.orders = next.orders ? this.buildOrders() : undefined;
  }

  private async persist(next: Settings): Promise<void> {
    this.save(next);
    await this.flush();
  }

  private async putBack(before: SecretChange[]): Promise<boolean> {
    try {
      const now = await Promise.all(before.map(({ name }) => this.secrets.get(name)));
      if (before.some(({ value }, index) => (now[index] ?? null) !== value)) await this.secrets.setMany(before);
      return true;
    } catch {
      return false;
    }
  }

  rotateSigningKey(): Promise<IdentitySetupStatus> {
    return this.change(async () => {
      this.requireEnabled();
      await this.secrets.set(SIGNING_SECRET, await newSigningKey());
    });
  }

  testOrders(orderId: string): Promise<OrdersTestResult> {
    return identityAwait(() => this.testOrdersWork(orderId));
  }

  private async testOrdersWork(orderId: string): Promise<OrdersTestResult> {
    this.requireEnabled();
    const orders = this.settings.orders;
    if (!orders) return { ok: false, reason: "not_configured" };
    if (!this.orders) return { ok: false, reason: "failed" };
    if (!(await this.secrets.has(CREDENTIAL_SECRET))) return { ok: false, reason: "no_credential" };
    const signing = await this.publicSigningKey();
    if (!signing) return { ok: false, reason: "no_signing_key" };
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) setupRequired();
    try {
      const resource = await this.orders.ownership(this.workspaceId, "orders", orderId, "orderId", AbortSignal.timeout(3_000));
      const signingVerified = await this.verifiesOwnSignature(orders.audience, signing.publicJwk);
      return { ok: true, signingVerified, ownership: { version: resource.version, assignedAccounts: resource.assignedAccountIds.length } };
    } catch {
      return { ok: false, reason: "failed" };
    }
  }

  close(): void {
    this.authorization = undefined;
    const store = this.store;
    this.store = undefined;
    // An injected store belongs to the Host that gave it.
    if (store && store !== this.injectedStore) void store.close();
    this.orders = undefined;
  }

  private requireEnabled(): void {
    if (!this.settings.enabled || !this.authorization) setupRequired();
  }

  private open(): void {
    let store: IdentityStorePort;
    let access: IdentityAccess;
    if (this.injectedStore) {
      store = this.injectedStore;
      access = { port: store, owner: this.owner, workspaceId: this.workspaceId };
    } else {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const sqlite = new SqliteIdentityStore(path.join(this.dir, "consumer-identity.db"));
      try {
        sqlite.claimWorkspace(this.owner, this.workspaceId);
        access = { port: sqlite, owner: this.owner, workspaceId: this.workspaceId };
      } catch (error) {
        sqlite.closeSync();
        throw error;
      }
      store = sqlite;
    }
    try {
      this.engine = this.buildEngine(this.settings.engine);
      this.orders = this.settings.orders ? this.buildOrders() : undefined;
      const engine: AuthorizationEngine = { check: (input, signal) => this.engine.check(input, signal) };
      this.resourceTypes = this.effectiveResourceTypes();
      const orders: CustomerDataAdapter = {
        ownership: (workspaceId, typeId, resourceId, ownershipIdField, signal) => this.requireOrders().then((orders) => orders.ownership(workspaceId, typeId, resourceId, ownershipIdField, signal)),
        read: (typeId, authority, resource, contextAction, readPath, signal) => this.requireOrders().then((orders) => orders.read(typeId, authority, resource, contextAction, readPath, signal)),
        list: (typeId, authority, listPath, signal) => this.requireOrders().then((orders) => orders.list(typeId, authority, listPath, signal)),
        resolveSender: async (workspaceId, channel, sender, signal) => {
          const orders = await this.usableOrders();
          return orders?.resolveSender ? orders.resolveSender(workspaceId, channel, sender, signal) : { status: "unavailable" };
        },
      };
      this.authorization = new ConsumerAuthorization(access, engine, orders, POLICY_REVISION, this.allowLoopback, this.resourceTypes);
      this.store = store;
    } catch (error) {
      if (store !== this.injectedStore) void store.close();
      throw error;
    }
  }

  /** The order API adapter, only while there is a signing key: without one no order call is made. */
  private async usableOrders(): Promise<CustomerDataAdapter | undefined> {
    return this.orders && (await this.secrets.has(SIGNING_SECRET)) ? this.orders : undefined;
  }

  private async requireOrders(): Promise<CustomerDataAdapter> {
    const orders = await this.usableOrders();
    if (!orders) throw new Error("order_unavailable");
    return orders;
  }

  private effectiveResourceTypes(): ResourceTypeDefinition[] {
    if (!this.settings.resources) return DEFAULT_RESOURCE_TYPES;
    try {
      return parseResourceTypes(this.settings.resources);
    } catch {
      setupRequired();
    }
  }

  private buildEngine(choice: IdentityEngineChoice): AuthorizationEngine {
    if (choice.kind === "scope") return createScopeAuthorizationEngine();
    try {
      return createCerbosAuthorizationEngine({ endpoint: choice.endpoint, allowLoopback: true, ...(this.fetcher ? { fetch: this.fetcher } : {}) });
    } catch {
      return setupRequired();
    }
  }

  private buildOrders(): CustomerDataAdapter {
    const orders = this.settings.orders;
    if (!orders) setupRequired();
    this.resourceTypes = this.effectiveResourceTypes();
    const adapter = createCustomerApiAdapter({
      endpoint: orders.endpoint,
      audience: orders.audience,
      credential: async () => {
        const credential = await this.secrets.get(CREDENTIAL_SECRET);
        // A setup that began since may have stored a credential meant for another address.
        if (this.orders !== adapter) throw new Error("order_unavailable");
        return credential ?? "";
      },
      signContext: (claims) => this.signContext(claims),
      allowLoopback: this.allowLoopback,
      resourceTypes: this.resourceTypes,
      ...(this.fetcher ? { fetch: this.fetcher } : {}),
    });
    return adapter;
  }

  private save(next: Settings): void {
    if (this.settingsStore) {
      const store = this.settingsStore;
      // Written in order; `flush` reports a failed write to the caller that made the change.
      this.writes = this.writes.then(() => store.put(this.owner, next)).catch((error: unknown) => {
        this.writeError = error;
      });
    } else {
      atomicWrite(this.settingsFile, `${JSON.stringify(next, null, 2)}\n`);
    }
    this.settings = next;
  }

  /** Waits until every settings change so far is saved; throws when one could not be. */
  async flush(): Promise<void> {
    await this.writes;
    const error = this.writeError;
    this.writeError = undefined;
    if (error !== undefined) throw new ConsumerAccessError("identity.setup_required");
  }

  private async privateSigningKey(): Promise<JWK | undefined> {
    const raw = await this.secrets.get(SIGNING_SECRET);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as JWK;
      return typeof parsed.kid === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private async publicSigningKey(): Promise<{ keyId: string; publicJwk: JWK } | null> {
    const key = await this.privateSigningKey();
    if (!key || !key.kid) return null;
    const { kty, crv, x, y, kid } = key;
    return { keyId: kid, publicJwk: { kty, crv, x, y, kid, alg: "ES256", use: "sig" } };
  }

  private async signContext(claims: Record<string, unknown>): Promise<string> {
    const jwk = await this.privateSigningKey();
    if (!jwk?.kid) throw new Error("order_unavailable");
    const key = await importJWK(jwk, "ES256");
    return new SignJWT(claims as Record<string, never>)
      .setProtectedHeader({ alg: "ES256", kid: jwk.kid, typ: CONTEXT_TYP })
      .sign(key);
  }

  private async verifiesOwnSignature(audience: string, publicJwk: JWK): Promise<boolean> {
    try {
      const now = Math.floor(Date.now() / 1000);
      const token = await this.signContext({ iss: "stageflow", aud: audience, sub: "signing-test", iat: now, exp: now + 30, jti: randomUUID() });
      await jwtVerify(token, await importJWK(publicJwk, "ES256"), { audience, algorithms: ["ES256"] });
      return true;
    } catch {
      return false;
    }
  }
}
