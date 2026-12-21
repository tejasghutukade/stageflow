import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { SecretSourceError, type SecretNamespace, type SecretSource } from "./secretSource.js";

export const STORE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_STORE_BYTES = 1048576;
const MAX_SECRET_LENGTH = 8192;
const MCP_SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_MCP_SECRET_BYTES = 16 * 1024;
const CURSOR_KEY_NAME = "api-key";

export function mcpSecretsFilePath(home: string): string {
  return path.join(home, "secrets", "mcp-secrets.json");
}

export type FileSecretSourceOptions = { credentialRoot: string; home: string };

export type SecretChange = { name: string; value: string | null };

/** Synchronous view of one namespace for one owner. Only the file implementation can offer it. */
export interface SyncSecrets {
  get(name: string): string | undefined;
  has(name: string): boolean;
  list(): string[];
  set(name: string, value: string): void;
  delete(name: string): void;
  setMany(changes: SecretChange[]): void;
  deleteWithPrefix(prefix: string): void;
}

function assertValidSecret(name: string, value: string): void {
  if (!STORE_NAME_PATTERN.test(name) || value.length === 0 || value.length > MAX_SECRET_LENGTH || /[\r\n\0]/.test(value)) {
    throw new SecretSourceError("SECRET_INVALID_INPUT");
  }
}

/** One JSON file, owner-only, replaced atomically. */
class CompactJsonStore implements SyncSecrets {
  constructor(private readonly file: string) {}

  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {};
    try {
      if (statSync(this.file).size > MAX_STORE_BYTES) throw new SecretSourceError("SECRET_RESOURCE_LIMIT");
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SecretSourceError("SECRET_STORAGE_FAILED");
      const out: Record<string, string> = {};
      for (const [name, value] of Object.entries(parsed)) if (typeof value === "string") out[name] = value;
      return out;
    } catch (error) {
      if (error instanceof SecretSourceError) throw error;
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
  }

  private write(values: Record<string, string>): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(values), { mode: 0o600 });
      renameSync(temporary, this.file);
      chmodSync(this.file, 0o600);
    } catch {
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
  }

  get(name: string): string | undefined {
    return this.read()[name];
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  list(): string[] {
    return Object.keys(this.read());
  }

  set(name: string, value: string): void {
    assertValidSecret(name, value);
    this.write({ ...this.read(), [name]: value });
  }

  delete(name: string): void {
    const values = this.read();
    if (!(name in values)) return;
    delete values[name];
    this.write(values);
  }

  setMany(changes: SecretChange[]): void {
    for (const { name, value } of changes) if (value !== null) assertValidSecret(name, value);
    if (changes.length === 0) return;
    const values = this.read();
    for (const { name, value } of changes) {
      if (value === null) delete values[name];
      else values[name] = value;
    }
    this.write(values);
  }

  deleteWithPrefix(prefix: string): void {
    const values = this.read();
    const kept = Object.fromEntries(Object.entries(values).filter(([name]) => !name.startsWith(prefix)));
    if (Object.keys(kept).length !== Object.keys(values).length) this.write(kept);
  }
}

function assertValidMcpSecret(name: string, value: string): void {
  if (!MCP_SECRET_NAME.test(name) || value.length === 0 || Buffer.byteLength(value) > MAX_MCP_SECRET_BYTES) {
    throw new SecretSourceError("SECRET_INVALID_INPUT");
  }
}

/** `<home>/secrets/mcp-secrets.json`: pretty JSON with a trailing newline, owner-only, replaced atomically. */
class McpJsonStore implements SyncSecrets {
  constructor(private readonly file: string) {}

  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SecretSourceError("SECRET_STORAGE_FAILED");
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === "string" && MCP_SECRET_NAME.test(name)) out[name] = value;
    }
    return out;
  }

  private write(values: Record<string, string>): void {
    const body = `${JSON.stringify(values, null, 2)}\n`;
    let temporary: string | undefined;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      temporary = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temporary, body, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.file);
    } catch {
      if (temporary !== undefined) {
        try {
          unlinkSync(temporary);
        } catch {
          /* temporary file was never created */
        }
      }
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
  }

  get(name: string): string | undefined {
    return this.read()[name];
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  list(): string[] {
    return Object.keys(this.read());
  }

  set(name: string, value: string): void {
    assertValidMcpSecret(name, value);
    this.write({ ...this.read(), [name]: value });
  }

  delete(name: string): void {
    const values = this.read();
    if (!Object.hasOwn(values, name)) return;
    delete values[name];
    this.write(values);
  }

  setMany(changes: SecretChange[]): void {
    for (const { name, value } of changes) if (value !== null) assertValidMcpSecret(name, value);
    if (changes.length === 0) return;
    const values = this.read();
    for (const { name, value } of changes) {
      if (value === null) delete values[name];
      else values[name] = value;
    }
    this.write(values);
  }

  deleteWithPrefix(prefix: string): void {
    const values = this.read();
    const kept = Object.fromEntries(Object.entries(values).filter(([name]) => !name.startsWith(prefix)));
    if (Object.keys(kept).length !== Object.keys(values).length) this.write(kept);
  }
}

function assertValidCursorKey(name: string, value: string): void {
  if (name !== CURSOR_KEY_NAME || value.length === 0 || value.length > MAX_SECRET_LENGTH || /[\r\n\0]/.test(value)) {
    throw new SecretSourceError("SECRET_INVALID_INPUT");
  }
}

/** `<credentialRoot>/agent/cursor-api-key`: one value as the file's text, owner-only. Exposed as `api-key`. */
class CursorKeyFile implements SyncSecrets {
  constructor(private readonly file: string) {}

  private read(): string | undefined {
    if (!existsSync(this.file)) return undefined;
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8").replace(/\r?\n$/, "").trim();
    } catch {
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
    return raw.length > 0 ? raw : undefined;
  }

  private write(value: string): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${value}\n`, { mode: 0o600 });
      renameSync(temporary, this.file);
      chmodSync(this.file, 0o600);
    } catch {
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
  }

  get(name: string): string | undefined {
    return name === CURSOR_KEY_NAME ? this.read() : undefined;
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  list(): string[] {
    return this.read() === undefined ? [] : [CURSOR_KEY_NAME];
  }

  set(name: string, value: string): void {
    assertValidCursorKey(name, value);
    this.write(value);
  }

  delete(name: string): void {
    if (name !== CURSOR_KEY_NAME) return;
    try {
      rmSync(this.file, { force: true });
    } catch {
      throw new SecretSourceError("SECRET_STORAGE_FAILED");
    }
  }

  setMany(changes: SecretChange[]): void {
    for (const { name, value } of changes) {
      if (value !== null) assertValidCursorKey(name, value);
      else if (name !== CURSOR_KEY_NAME) throw new SecretSourceError("SECRET_INVALID_INPUT");
    }
    const last = changes[changes.length - 1];
    if (!last) return;
    if (last.value === null) this.delete(last.name);
    else this.write(last.value);
  }

  deleteWithPrefix(prefix: string): void {
    if (CURSOR_KEY_NAME.startsWith(prefix)) this.delete(CURSOR_KEY_NAME);
  }
}

/** Where an embedded Host's other owners keep their secrets, under the credential root. */
const OWNER_SECRETS_DIR = "owners";

/** An owner's secrets directory: a digest of its id, so the id itself never reaches a path. */
export function ownerSecretsDirName(owner: OwnerScope): string {
  return createHash("sha256").update(owner.id).digest("hex").slice(0, 32);
}

class FileSecretSourceImpl implements SecretSource {
  private readonly stores = new Map<SecretNamespace, SyncSecrets>();
  /** Other owners' channel and identity stores, by owner directory and namespace. */
  private readonly ownerStores = new Map<string, SyncSecrets>();

  constructor(private readonly options: FileSecretSourceOptions) {}

  sync(owner: OwnerScope, ns: SecretNamespace): SyncSecrets {
    if (sameOwner(owner, LOCAL_OWNER)) return this.store(ns);
    // Another owner of an embedded Host keeps channel and identity secrets of its own; MCP and Cursor keys stay local.
    if (ns !== "channels" && ns !== "identity") throw new SecretSourceError("SECRET_OWNER_UNSUPPORTED");
    const key = `${ownerSecretsDirName(owner)}\n${ns}`;
    const existing = this.ownerStores.get(key);
    if (existing) return existing;
    const created = new CompactJsonStore(
      path.join(this.options.credentialRoot, OWNER_SECRETS_DIR, ownerSecretsDirName(owner), `${ns === "channels" ? "channel" : ns}-secrets.json`),
    );
    this.ownerStores.set(key, created);
    return created;
  }

  private store(ns: SecretNamespace): SyncSecrets {
    const existing = this.stores.get(ns);
    if (existing) return existing;
    const created = this.create(ns);
    this.stores.set(ns, created);
    return created;
  }

  private create(ns: SecretNamespace): SyncSecrets {
    const { credentialRoot, home } = this.options;
    if (ns === "channels") return new CompactJsonStore(path.join(credentialRoot, "channel-secrets.json"));
    if (ns === "identity") return new CompactJsonStore(path.join(credentialRoot, "identity-secrets.json"));
    if (ns === "mcp") return new McpJsonStore(mcpSecretsFilePath(home));
    if (ns === "cursor") return new CursorKeyFile(path.join(credentialRoot, "agent", "cursor-api-key"));
    throw new SecretSourceError("SECRET_INVALID_INPUT");
  }

  async get(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<string | undefined> {
    return this.sync(owner, ns).get(name);
  }

  async has(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<boolean> {
    return this.sync(owner, ns).has(name);
  }

  async list(owner: OwnerScope, ns: SecretNamespace): Promise<string[]> {
    return this.sync(owner, ns).list();
  }

  async set(owner: OwnerScope, ns: SecretNamespace, name: string, value: string): Promise<void> {
    this.sync(owner, ns).set(name, value);
  }

  async delete(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<void> {
    this.sync(owner, ns).delete(name);
  }

  async setMany(owner: OwnerScope, ns: SecretNamespace, changes: SecretChange[]): Promise<void> {
    this.sync(owner, ns).setMany(changes);
  }
}

/**
 * Keeps today's files: `channel-secrets.json`, `identity-secrets.json` and `agent/cursor-api-key` in
 * the credential root, and `secrets/mcp-secrets.json` under the home, for the local owner.
 * Every other owner of an embedded Host keeps its channel and identity secrets in
 * `owners/<digest of the owner id>/` under the credential root; the owner id never reaches a path.
 * Their MCP and Cursor secrets are refused (`SECRET_OWNER_UNSUPPORTED`).
 */
export function createFileSecretSource(options: FileSecretSourceOptions): SecretSource {
  return new FileSecretSourceImpl(options);
}

/**
 * Synchronous access for callers that cannot await (`SecretReader`/`SecretWriter`). Only a source
 * made by `createFileSecretSource` can be bound, because its work is synchronous underneath.
 */
export function bindSyncSecrets(source: SecretSource, owner: OwnerScope, ns: SecretNamespace): SyncSecrets {
  if (!(source instanceof FileSecretSourceImpl)) throw new SecretSourceError("SECRET_STORAGE_FAILED");
  return {
    get: (name) => source.sync(owner, ns).get(name),
    has: (name) => source.sync(owner, ns).has(name),
    list: () => source.sync(owner, ns).list(),
    set: (name, value) => source.sync(owner, ns).set(name, value),
    delete: (name) => source.sync(owner, ns).delete(name),
    setMany: (changes) => source.sync(owner, ns).setMany(changes),
    deleteWithPrefix: (prefix) => source.sync(owner, ns).deleteWithPrefix(prefix),
  };
}
