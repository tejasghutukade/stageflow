/**
 * The text kept in an `McpGrantStore`: one server's record, encrypted with AES-256-GCM. The key is an `mcp` secret of
 * the record's owner. Its name holds a time-sortable id, so two processes that each make a first key cannot overwrite
 * each other's, and a new key is rotated in by adding a newer name.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { MCP_GRANT_KEY_PREFIX } from "../../runtime/stageEnvironment.js";
import type { SecretSource } from "../../secrets/secretSource.js";

/** Every field but `serverUrl` is optional. Fields a later release adds are kept. */
export type McpGrantRecord = {
  /** The server the record is for. It applies to an entry with this URL only. */
  serverUrl: string;
  signIn?: {
    issuer: string;
    tokenEndpoint: string;
    revocationEndpoint?: string;
    metadataUrl?: string;
    clientId?: string;
  };
  /** A client this Host registered. A configured client's secret is never kept. */
  client?: { clientId: string; clientSecret?: string; issuer?: string; redirectUri?: string };
  tokens?: { accessToken: string; refreshToken?: string; expiresAt?: number; scope?: string };
  /** The authorization server refused the grant. */
  dead?: boolean;
  /** Scope a server asked for and was not granted, to request at the next sign-in. */
  widerScope?: { scope: string; asked: number };
  pending?: McpPendingSignIn;
  /** Held while one caller posts a refresh token or a code. `until` is in milliseconds. */
  lease?: { id: string; until: number };
};

export type McpPendingSignIn = {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  authorizationUrl: string;
  issuer: string;
  tokenEndpoint: string;
  /** The authorization server's metadata as read when the sign-in began. */
  metadata: Record<string, unknown>;
  resource?: string;
  scope?: string;
  issRequired: boolean;
  metadataUrl?: string;
  /** A client registered for this sign-in. */
  client?: McpGrantRecord["client"];
  /** What the entry said about the client, to tell whether it changed. */
  fingerprint: string;
  expiresAt: number;
};

/** The secret source failed, or the record cannot be opened. Never taken for signed out. */
export class McpGrantUnreadableError extends Error {
  constructor(readonly reason: "key_source" | "key_missing" | "corrupt") {
    super(reason === "key_missing"
      ? "The key of this sign-in is not in the secret source"
      : reason === "corrupt"
        ? "The stored sign-in could not be decrypted"
        : "The secret source holding the sign-in key could not be read");
    this.name = "McpGrantUnreadableError";
  }
}

const aad = (owner: OwnerScope, server: string): Buffer => Buffer.from(`stageflow.mcp-grant.v1\0${owner.id}\0${server}`, "utf8");

async function fromSource<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    throw new McpGrantUnreadableError("key_source");
  }
}

async function readKey(secrets: SecretSource, owner: OwnerScope, kid: string): Promise<Buffer> {
  const value = await fromSource(() => secrets.get(owner, "mcp", `${MCP_GRANT_KEY_PREFIX}${kid}`));
  const key = value === undefined ? undefined : Buffer.from(value, "base64");
  if (key === undefined || key.length !== 32) throw new McpGrantUnreadableError("key_missing");
  return key;
}

/** The newest key, made when there is none. */
async function writingKey(secrets: SecretSource, owner: OwnerScope): Promise<{ kid: string; key: Buffer }> {
  const names = await fromSource(() => secrets.list(owner, "mcp"));
  let kid = names
    .filter((name) => name.startsWith(MCP_GRANT_KEY_PREFIX))
    .map((name) => name.slice(MCP_GRANT_KEY_PREFIX.length))
    .sort()
    .at(-1);
  if (kid === undefined) {
    kid = `${Date.now().toString(16).padStart(12, "0")}${randomBytes(4).toString("hex")}`.toUpperCase();
    const made = kid;
    await fromSource(() => secrets.set(owner, "mcp", `${MCP_GRANT_KEY_PREFIX}${made}`, randomBytes(32).toString("base64")));
  }
  return { kid, key: await readKey(secrets, owner, kid) };
}

export async function sealMcpGrant(
  secrets: SecretSource,
  owner: OwnerScope,
  server: string,
  record: McpGrantRecord,
): Promise<string> {
  const { kid, key } = await writingKey(secrets, owner);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(owner, server));
  const ct = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
  return JSON.stringify({
    v: 1,
    alg: "A256GCM",
    kid,
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  });
}

export async function openMcpGrant(
  secrets: SecretSource,
  owner: OwnerScope,
  server: string,
  text: string,
): Promise<McpGrantRecord> {
  let envelope: { v?: unknown; alg?: unknown; kid?: unknown; iv?: unknown; ct?: unknown; tag?: unknown };
  try {
    envelope = JSON.parse(text) as typeof envelope;
  } catch {
    throw new McpGrantUnreadableError("corrupt");
  }
  const { v, alg, kid, iv, ct, tag } = envelope ?? {};
  if (v !== 1 || alg !== "A256GCM" || typeof kid !== "string" || typeof iv !== "string" || typeof ct !== "string" || typeof tag !== "string") {
    throw new McpGrantUnreadableError("corrupt");
  }
  const key = await readKey(secrets, owner, kid);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"), { authTagLength: 16 });
    decipher.setAAD(aad(owner, server));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
    const record = JSON.parse(plain.toString("utf8")) as McpGrantRecord;
    if (typeof record.serverUrl !== "string") throw new Error("no server");
    return record;
  } catch {
    throw new McpGrantUnreadableError("corrupt");
  }
}
