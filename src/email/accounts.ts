import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { agentProjectKey } from "../agents/projectKey.js";
import { hostConfigStore } from "../config/hostConfigSelection.js";
import { isHostConfigConflict, type HostConfigKey } from "../config/hostConfigStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { requestOwnerOrLocal } from "../config/fileHostConfigStore.js";
import { EmailError, type EmailAccountStatus } from "./port.js";
import { attachmentLimitsSchema } from "./attachments.js";

export type EmailSecretBag = {
  get(ref: string): string | undefined;
  set(ref: string, value: string): void;
};

function createMemorySecretBag(): EmailSecretBag {
  const bag = new Map<string, string>();
  return {
    get(ref) { return bag.get(ref); },
    set(ref, value) { bag.set(ref, value); },
  };
}

const authSchema = z.object({
  type: z.enum(["password", "oauth2"]),
  secretRef: z.string().regex(/^(env:[A-Za-z_][A-Za-z0-9_]*|local:[a-f0-9]{64})$/),
  expiresAt: z.iso.datetime().optional(),
}).strict().refine(auth => auth.type !== "oauth2" || auth.expiresAt !== undefined);
const connectionSchema = z.object({
  host: z.string().min(1).max(253).regex(/^[A-Za-z0-9.:-]+$/),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(320),
  tls: z.enum(["implicit", "starttls", "none"]).default("implicit"),
  auth: authSchema,
}).strict();
const accountSchema = z.object({
  displayName: z.string().min(1).max(200), address: z.email(), enabled: z.boolean().default(true),
  adapter: z.literal("local").default("local"),
  folders: z.array(z.string().min(1).max(200)).min(1).max(20).default(["INBOX"]),
  senderAliases: z.array(z.email()).max(20).default([]),
  imap: connectionSchema, smtp: connectionSchema,
  allowInsecureLocalDevelopment: z.boolean().default(false),
  connectionTimeoutMs: z.number().int().min(100).max(60000).default(10000),
  pollingIntervalMs: z.number().int().min(1000).max(3600000).default(60000),
  reconnectMaxDelayMs: z.number().int().min(1000).max(3600000).default(60000),
  searchWorkLimit: z.number().int().min(1).max(10000).default(1000),
  attachmentLimits: attachmentLimitsSchema.default({ count: 10, perFileBytes: 2097152, totalBytes: 5242880, downloadBytes: 8388608 }),
  sentFolder: z.string().min(1).max(200).optional(),
  sentCopyPolicy: z.enum(["provider-managed", "imap-append"]).default("provider-managed"),
  sentCopyMaxBytes: z.number().int().min(1).max(50331648).default(8388608),
}).strict();

export type EmailAccountInput = z.input<typeof accountSchema>;
export type EmailConnection = z.output<typeof connectionSchema>;
export type EmailAccount = z.output<typeof accountSchema> & { accountId: string; scope: string };
type AccountState = { version: 1; scope: string; accounts: EmailAccount[]; health: Record<string, EmailAccountStatus>; yamlManagedAccountIds?: string[] };
const yamlFileLimit = 262144;
const yamlFileSchema = z.object({
  version: z.literal(1),
  accounts: z.array(z.object({ accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/) }).passthrough()).max(100),
}).strict();

function parseAccount(input: unknown): z.output<typeof accountSchema> {
  const parsed = accountSchema.safeParse(input);
  if (!parsed.success) throw new EmailError("EMAIL_INVALID_INPUT");
  if (parsed.data.sentCopyPolicy === "imap-append" && !parsed.data.sentFolder) throw new EmailError("EMAIL_INVALID_INPUT");
  for (const connection of [parsed.data.imap, parsed.data.smtp]) {
    if (connection.tls === "none" && (!parsed.data.allowInsecureLocalDevelopment ||
      !["127.0.0.1", "::1", "localhost"].includes(connection.host.toLowerCase()))) {
      throw new EmailError("EMAIL_INVALID_INPUT");
    }
  }
  return parsed.data;
}

function startupAccounts(file: string, scope: string, secrets: EmailSecretBag): EmailAccount[] {
  let descriptor: number;
  try { descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new EmailError("EMAIL_STORAGE_FAILED");
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new EmailError("EMAIL_INVALID_INPUT");
    if (stat.size > yamlFileLimit) throw new EmailError("EMAIL_RESOURCE_LIMIT");
    const bytes = Buffer.alloc(yamlFileLimit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > yamlFileLimit) throw new EmailError("EMAIL_RESOURCE_LIMIT");
    const document = parseDocument(bytes.toString("utf8", 0, length), { uniqueKeys: true, strict: true });
    if (document.errors.length || document.warnings.length) throw new EmailError("EMAIL_INVALID_INPUT");
    const parsed = yamlFileSchema.safeParse(document.toJS({ maxAliasCount: 0 }));
    if (!parsed.success) throw new EmailError("EMAIL_INVALID_INPUT");
    const ids = new Set<string>();
    const pendingSecrets = new Map<string, string>();
    const configured = parsed.data.accounts.map(({ accountId, ...input }) => {
      if (ids.has(accountId)) throw new EmailError("EMAIL_INVALID_INPUT");
      ids.add(accountId);
      const normalized = structuredClone(input);
      for (const protocol of ["imap", "smtp"] as const) {
        const connection = normalized[protocol] as { host?: string; auth?: Record<string, unknown> } | undefined;
        const auth = connection?.auth;
        if (auth?.type !== "password") continue;
        let password = auth.password;
        if (password === undefined && typeof auth.secretRef === "string"
          && !auth.secretRef.startsWith("env:") && !auth.secretRef.startsWith("local:")) {
          password = auth.secretRef;
        }
        if (password === undefined) continue;
        if (typeof password !== "string" || !password.length || (auth.password !== undefined && auth.secretRef !== undefined)) throw new EmailError("EMAIL_INVALID_INPUT");
        const reference = `local:${createHash("sha256").update(JSON.stringify([scope, accountId, protocol])).digest("hex")}`;
        const gmailAppPassword = connection?.host?.endsWith(".gmail.com") && /^[a-z]{4}( [a-z]{4}){3}$/.test(password);
        pendingSecrets.set(reference, gmailAppPassword ? password.replaceAll(" ", "") : password);
        delete auth.password;
        auth.secretRef = reference;
      }
      return { ...parseAccount(normalized), accountId, scope };
    });
    for (const [reference, secret] of pendingSecrets) secrets.set(reference, secret);
    return configured;
  } catch (error) {
    if (error instanceof EmailError) throw error;
    throw new EmailError("EMAIL_INVALID_INPUT");
  } finally { closeSync(descriptor); }
}

/**
 * One project's accounts, as the Host's configuration keeps them (by default `.stageflow/email-accounts.json`).
 * `open` reads them; reads then return copies, and each change is saved over the text it was made from.
 */
export class EmailAccounts {
  readonly scope: string;
  readonly secrets: EmailSecretBag;
  readonly owner: OwnerScope;
  private state: AccountState;
  /** The saved text `state` came from. */
  private text: string | undefined;
  private opened = false;
  private opening: Promise<void> | undefined;
  private changes: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(accountId: string) => void>();

  constructor(cwd: string, secrets: EmailSecretBag = createMemorySecretBag(), owner: OwnerScope = requestOwnerOrLocal()) {
    this.scope = path.resolve(cwd);
    this.secrets = secrets;
    this.owner = owner;
    this.state = this.empty();
  }

  /** Reads the saved accounts and `email.yaml` once. A read that fails is tried again by the next call. */
  async open(): Promise<this> {
    if (!this.opened) {
      this.opening ??= this.load().finally(() => { this.opening = undefined; });
      await this.opening;
    }
    return this;
  }

  private empty(): AccountState {
    return { version: 1, scope: this.scope, accounts: [], health: {} };
  }

  private get config() {
    return hostConfigStore({ cwd: this.scope, hostOwner: this.owner });
  }

  private get key(): HostConfigKey {
    return `email-accounts:${agentProjectKey(this.scope)}`;
  }

  private async load(): Promise<void> {
    await this.read();
    const configured = startupAccounts(path.join(this.scope, "email.yaml"), this.scope, this.secrets);
    await this.change(() => this.syncStartupAccounts(configured));
    this.opened = true;
  }

  private async read(): Promise<void> {
    let text: string | undefined;
    try {
      text = await this.config.get(this.owner, this.key);
    } catch {
      throw new EmailError("EMAIL_STORAGE_FAILED");
    }
    this.state = text === undefined ? this.empty() : this.parse(text);
    this.text = text;
  }

  private parse(text: string): AccountState {
    try {
      const saved = JSON.parse(text) as AccountState;
      if (saved.version !== 1 || saved.scope !== this.scope || !Array.isArray(saved.accounts)) {
        throw new Error();
      }
      const state = { ...saved, accounts: saved.accounts.map(({ accountId, scope, ...input }) => {
        if (typeof accountId !== "string" || scope !== this.scope) throw new Error();
        return { ...parseAccount(input), accountId, scope };
      }) };
      const ids = state.accounts.map(account => account.accountId);
      const managed = saved.yamlManagedAccountIds ?? [];
      if (new Set(ids).size !== ids.length || !Array.isArray(managed) || new Set(managed).size !== managed.length
        || managed.some(id => typeof id !== "string" || !ids.includes(id))) throw new Error();
      return state;
    } catch {
      throw new EmailError("EMAIL_INVALID_INPUT");
    }
  }

  /**
   * Saves what `apply` makes of the current state, one change at a time. `apply` must not mutate the state; when the
   * saved text changed underneath, it is read again and `apply` runs on that. Undefined means nothing to save.
   */
  private change(apply: () => AccountState | undefined, fresh = false): Promise<void> {
    const run = this.changes.then(async () => {
      if (fresh) await this.read();
      for (let attempt = 1; ; attempt += 1) {
        const next = apply();
        if (!next) return;
        const text = `${JSON.stringify(next, null, 2)}\n`;
        try {
          await this.persist(text);
        } catch (error) {
          if (!isHostConfigConflict(error)) throw new EmailError("EMAIL_STORAGE_FAILED");
          if (attempt >= 3) throw new EmailError("EMAIL_OPERATION_CONFLICT");
          await this.read();
          continue;
        }
        this.state = next;
        this.text = text;
        return;
      }
    });
    this.changes = run.catch(() => undefined);
    return run;
  }

  private persist(text: string): Promise<void> {
    return this.config.put(this.owner, this.key, text, { expected: this.text });
  }

  private ensureOpen(): void {
    if (!this.opened) throw new EmailError("EMAIL_STORAGE_FAILED");
  }

  list(): EmailAccount[] {
    this.ensureOpen();
    return structuredClone(this.state.accounts);
  }
  get(accountId: string, requireEnabled = true): EmailAccount {
    this.ensureOpen();
    const account = this.find(accountId);
    if (requireEnabled && !account.enabled) throw new EmailError("EMAIL_ACCOUNT_DISABLED");
    return structuredClone(account);
  }
  private find(accountId: string): EmailAccount {
    const account = this.state.accounts.find(a => a.accountId === accountId && a.scope === this.scope);
    if (!account) throw new EmailError("EMAIL_ACCOUNT_NOT_FOUND");
    return account;
  }
  async create(input: unknown): Promise<EmailAccount> {
    await this.open();
    const account = { ...parseAccount(input), accountId: randomUUID(), scope: this.scope };
    await this.change(() => ({ ...this.state, accounts: [...this.state.accounts, account] }));
    this.notify(account.accountId);
    return structuredClone(account);
  }
  async update(accountId: string, patch: unknown): Promise<EmailAccount> {
    await this.open();
    let account: EmailAccount | undefined;
    await this.change(() => {
      this.requireHttpAccount(accountId);
      const { accountId: _id, scope: _scope, ...current } = this.find(accountId);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new EmailError("EMAIL_INVALID_INPUT");
      const replaced = { ...parseAccount({ ...current, ...patch }), accountId, scope: this.scope };
      account = replaced;
      return { ...this.state, accounts: this.state.accounts.map(a => a.accountId === accountId ? replaced : a), health: this.healthWithout([accountId]) };
    });
    this.notify(accountId);
    return structuredClone(account!);
  }
  async remove(accountId: string): Promise<void> {
    await this.open();
    await this.change(() => {
      this.requireHttpAccount(accountId);
      this.find(accountId);
      return { ...this.state, accounts: this.state.accounts.filter(a => a.accountId !== accountId), health: this.healthWithout([accountId]) };
    });
    this.notify(accountId);
  }
  health(accountId: string): EmailAccountStatus | undefined {
    this.get(accountId, false);
    return structuredClone(this.state.health[accountId]);
  }
  /**
   * Saves a check's result, unless a newer one is saved. `checked` is the account as it was checked: when the saved
   * one is no longer that, nothing is saved and this throws.
   */
  async recordHealth(status: EmailAccountStatus, checked?: EmailAccount): Promise<void> {
    await this.open();
    await this.change(() => {
      const current = this.get(status.accountId);
      if (checked !== undefined && JSON.stringify(current) !== JSON.stringify(checked)) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
      const saved = this.state.health[status.accountId];
      if (saved !== undefined && Date.parse(saved.checkedAt) > Date.parse(status.checkedAt)) return undefined;
      return { ...this.state, health: { ...this.state.health, [status.accountId]: structuredClone(status) } };
    }, true);
  }
  onChange(listener: (accountId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify(accountId: string): void {
    for (const listener of this.listeners) listener(accountId);
  }
  private healthWithout(accountIds: readonly string[]): AccountState["health"] {
    return Object.fromEntries(Object.entries(this.state.health).filter(([id]) => !accountIds.includes(id)));
  }
  private requireHttpAccount(accountId: string): void {
    if (this.state.yamlManagedAccountIds?.includes(accountId)) throw new EmailError("EMAIL_OPERATION_CONFLICT");
  }
  /** The state after `email.yaml`'s accounts are applied, or undefined when they change nothing. */
  private syncStartupAccounts(configured: EmailAccount[]): AccountState | undefined {
    const managed = new Set(this.state.yamlManagedAccountIds ?? []);
    for (const account of configured) {
      if (!managed.has(account.accountId) && this.state.accounts.some(saved => saved.accountId === account.accountId)) {
        throw new EmailError("EMAIL_OPERATION_CONFLICT");
      }
    }
    const declared = new Map(configured.map(account => [account.accountId, account]));
    const changed = new Set<string>();
    const accounts = this.state.accounts.map(saved => {
      const replacement = declared.get(saved.accountId);
      declared.delete(saved.accountId);
      const account = replacement ?? (managed.has(saved.accountId) ? { ...saved, enabled: false } : saved);
      if (JSON.stringify(account) !== JSON.stringify(saved)) changed.add(saved.accountId);
      return account;
    });
    for (const account of declared.values()) { accounts.push(account); changed.add(account.accountId); }
    for (const account of configured) managed.add(account.accountId);
    if (!changed.size) return undefined;
    return { ...this.state, accounts, health: this.healthWithout([...changed]), yamlManagedAccountIds: [...managed] };
  }
}

export function resolveEmailSecret(
  connection: EmailConnection,
  secrets: EmailSecretBag,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (connection.auth.type === "oauth2" && connection.auth.expiresAt &&
    Date.parse(connection.auth.expiresAt) <= Date.now()) throw new EmailError("EMAIL_TOKEN_EXPIRED");
  const secret = connection.auth.secretRef.startsWith("local:")
    ? secrets.get(connection.auth.secretRef)
    : env[connection.auth.secretRef.slice(4)];
  if (!secret) throw new EmailError("EMAIL_AUTH_FAILED");
  return secret;
}
