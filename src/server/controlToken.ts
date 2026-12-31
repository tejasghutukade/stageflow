import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { loadHostConfig, parseBool } from "../config/hostConfig.js";
import { SecretFromEnvError, readSecretFromEnvOrFile } from "../config/secretFromEnvOrFile.js";
import { createOwnerOnlyDirectory, globalStageflowHome } from "../project/globalHome.js";
import { SF_STAGE_WORKER } from "../runtime/stageWorkerProtocol.js";
import { isLoopbackHostname, isLoopbackRemoteAddress } from "./allowedHosts.js";
import { isEvalInternalPath } from "./evalInternalRoutes.js";
import { matchLiveViewRoute } from "./liveViewPath.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { insufficientScopeBody, scopeAllows, type ControlScope } from "../owner/access.js";

export type { ControlScope } from "../owner/access.js";

/** The kind of token that matched. `drive` is the full control token; `tokenAccessScope` gives what it allows. */
export type TokenKind = "read" | "drive";

export type BearerAuth = {
  scope: TokenKind;
  caller_id: string;
};

export type NamedDriveToken = {
  caller_id: string;
  digest: Buffer;
};

export type ControlTokens = {
  driveDigest: Buffer | undefined;
  readDigest: Buffer | undefined;
  namedDrive: readonly NamedDriveToken[];
};

const CONTROL_TOKEN_PREFIX = "STAGEFLOW_CONTROL_TOKEN_";
export const DEFAULT_CALLER_ID = "default";
/** Generated when the operator did not set STAGEFLOW_CONTROL_TOKEN or _FILE. */
export const CONTROL_TOKEN_FILENAME = "control-token";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function validateToken(token: string, label: string): string {
  if (!token || /\s/.test(token) || token.length < 32) {
    throw new Error(
      `${label} requires a token of at least 32 characters with no whitespace`,
    );
  }
  return token;
}

function normalizeCallerId(name: string): string {
  return name.toLowerCase();
}

/** Parse named drive callers from STAGEFLOW_CONTROL_TOKEN_<NAME> / _FILE. */
export function listNamedControlTokenEnvKeys(
  env: NodeJS.ProcessEnv = process.env,
): Array<{ envKey: string; caller_id: string; isFile: boolean }> {
  const out: Array<{ envKey: string; caller_id: string; isFile: boolean }> = [];
  const seen = new Set<string>();
  for (const key of Object.keys(env)) {
    if (!key.startsWith(CONTROL_TOKEN_PREFIX)) continue;
    let namePart: string;
    let isFile = false;
    if (key.endsWith("_FILE")) {
      namePart = key.slice(CONTROL_TOKEN_PREFIX.length, -"_FILE".length);
      isFile = true;
    } else {
      namePart = key.slice(CONTROL_TOKEN_PREFIX.length);
    }
    if (namePart === "" || namePart === "FILE") continue;
    const caller_id = normalizeCallerId(namePart);
    const dedupe = `${caller_id}:${isFile ? "file" : "plain"}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({ envKey: key, caller_id, isFile });
  }
  return out;
}

function assertUniqueDigests(
  entries: Array<{ label: string; digest: Buffer }>,
): void {
  const byHex = new Map<string, string>();
  for (const entry of entries) {
    const hex = entry.digest.toString("hex");
    const prior = byHex.get(hex);
    if (prior !== undefined) {
      throw new Error(
        `Duplicate control token digests for ${prior} and ${entry.label}`,
      );
    }
    byHex.set(hex, entry.label);
  }
}

export function loadControlTokens(
  env: NodeJS.ProcessEnv = process.env,
  extraDriveToken?: string,
): ControlTokens {
  const driveRaw =
    readSecretFromEnvOrFile(env, "STAGEFLOW_CONTROL_TOKEN") ??
    (extraDriveToken !== undefined && extraDriveToken.length > 0
      ? extraDriveToken
      : undefined);
  const readRaw = readSecretFromEnvOrFile(env, "STAGEFLOW_READ_TOKEN");

  const callerBases = new Map<string, string>();
  for (const named of listNamedControlTokenEnvKeys(env)) {
    const base = named.isFile
      ? named.envKey.slice(0, -"_FILE".length)
      : named.envKey;
    if (!callerBases.has(named.caller_id)) {
      callerBases.set(named.caller_id, base);
    }
  }

  const namedDrive: NamedDriveToken[] = [];
  for (const [caller_id, base] of callerBases) {
    const raw = readSecretFromEnvOrFile(env, base);
    if (raw === undefined) continue;
    namedDrive.push({
      caller_id,
      digest: digest(validateToken(raw, base)),
    });
  }

  const driveDigest = driveRaw
    ? digest(validateToken(driveRaw, "STAGEFLOW_CONTROL_TOKEN"))
    : undefined;
  const readDigest = readRaw
    ? digest(validateToken(readRaw, "STAGEFLOW_READ_TOKEN"))
    : undefined;

  const uniqueness: Array<{ label: string; digest: Buffer }> = [];
  if (driveDigest) {
    uniqueness.push({ label: "STAGEFLOW_CONTROL_TOKEN", digest: driveDigest });
  }
  if (readDigest) {
    uniqueness.push({ label: "STAGEFLOW_READ_TOKEN", digest: readDigest });
  }
  for (const named of namedDrive) {
    uniqueness.push({
      label: `STAGEFLOW_CONTROL_TOKEN_${named.caller_id}`,
      digest: named.digest,
    });
  }
  assertUniqueDigests(uniqueness);

  return { driveDigest, readDigest, namedDrive };
}

export type EnsuredHostControlToken = {
  /** True only when this process minted a token that is not on disk yet. */
  generated: boolean;
  /** Plaintext when this process minted it or read a reusable file. */
  token?: string;
  filePath?: string;
  /** Write `filePath` only after listen succeeds. */
  pendingWrite?: boolean;
};

function operatorSetControlToken(env: NodeJS.ProcessEnv): boolean {
  const plain = env.STAGEFLOW_CONTROL_TOKEN;
  const file = env.STAGEFLOW_CONTROL_TOKEN_FILE;
  if (
    (plain !== undefined && plain.length > 0) ||
    (file !== undefined && file.length > 0)
  ) {
    return true;
  }
  return listNamedControlTokenEnvKeys(env).some((named) => {
    const value = env[named.envKey];
    return value !== undefined && value.length > 0;
  });
}

function resolveControlTokenHome(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.STAGEFLOW_HOME?.trim();
  if (raw) {
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(process.cwd(), raw);
  }
  if (env === process.env) return path.join(os.homedir(), ".stageflow");
  return undefined;
}

export function controlTokenFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(controlTokenDirectory(env), CONTROL_TOKEN_FILENAME);
}

/**
 * What `/api/auth-hint` answers: where the token lives, so the console can say how to find it.
 * `source: "env"` is `STAGEFLOW_CONTROL_TOKEN`; `"operator"` is tokens the embedder passed to `createHost`.
 */
export type AuthHint = { tokenFile: string | null; source?: "env" | "operator" };

/**
 * The token file path only for a loopback caller, never the token. Any caller learns that the token is not in a file
 * (`source`), so the console does not send it looking for one.
 */
export function authHintBody(
  remoteAddress: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: { tokensInjected?: boolean } = {},
): AuthHint {
  const active: AuthHint = options.tokensInjected === true ? { tokenFile: null, source: "operator" } : activeControlTokenSource(env);
  if (isLoopbackRemoteAddress(remoteAddress)) return active;
  return active.source !== undefined ? { tokenFile: null, source: active.source } : { tokenFile: null };
}

/**
 * Where the drive token this process uses lives: the operator's `STAGEFLOW_CONTROL_TOKEN_FILE`, the plain env var
 * (no file to show), or `$STAGEFLOW_HOME/control-token`.
 */
export function activeControlTokenSource(
  env: NodeJS.ProcessEnv = process.env,
): { tokenFile: string | null; source?: "env" } {
  const file = env.STAGEFLOW_CONTROL_TOKEN_FILE?.trim();
  if (file) return { tokenFile: file };
  if (env.STAGEFLOW_CONTROL_TOKEN?.trim()) return { tokenFile: null, source: "env" };
  if (!controlTokenRequired(env)) return { tokenFile: null };
  return { tokenFile: controlTokenFilePath(env) };
}

function controlTokenDirectory(env: NodeJS.ProcessEnv): string {
  const raw = env.STAGEFLOW_HOME?.trim();
  if (raw) {
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(process.cwd(), raw);
  }
  if (env === process.env) return globalStageflowHome();
  return path.join(os.homedir(), ".stageflow");
}

/** Read a regular file without following a symlink. Missing, symlink, or loop → undefined. */
function readControlTokenFile(filePath: string): string | undefined {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SecretFromEnvError(
      `Failed to read control token file ${filePath}: ${detail}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) return undefined;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return undefined;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SecretFromEnvError(
      `Failed to read control token file ${filePath}: ${detail}`,
    );
  }
  try {
    return readFileSync(fd, "utf8").replace(/\r?\n$/, "");
  } finally {
    closeSync(fd);
  }
}

/**
 * Reuse only a regular file owned by this user, mode 0600, with a valid token.
 * 0644, a symlink, or another owner is not reusable.
 */
type ReusableControlToken = { token: string } | { reason: string } | undefined;

/** The token in `filePath` if it may be reused, the reason it may not, or undefined when there is no file. */
function readReusableControlToken(filePath: string): ReusableControlToken {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SecretFromEnvError(
      `Failed to read control token file ${filePath}: ${detail}`,
    );
  }
  if (st.isSymbolicLink()) return { reason: "it is a symbolic link" };
  if (!st.isFile()) return { reason: "it is not a regular file" };
  if (process.platform !== "win32") {
    const uid = process.getuid?.();
    if (uid === undefined || st.uid !== uid) return { reason: "it is owned by another user" };
    const mode = st.mode & 0o777;
    if (mode !== 0o600) return { reason: `its mode is ${mode.toString(8).padStart(4, "0")}, not 0600` };
  }
  const text = readControlTokenFile(filePath);
  if (text === undefined || text.length === 0) return { reason: "it is empty" };
  try {
    return { token: validateToken(text, "STAGEFLOW_CONTROL_TOKEN") };
  } catch {
    return { reason: "it does not hold a valid token (32+ characters, no whitespace)" };
  }
}

function readInstalledControlToken(env: NodeJS.ProcessEnv): string | undefined {
  const home = resolveControlTokenHome(env);
  if (home === undefined) return undefined;
  return readControlTokenFile(path.join(home, CONTROL_TOKEN_FILENAME));
}

/**
 * Write `control-token.<pid>.tmp` with O_EXCL and mode 0600, fsync, then rename
 * over the destination. rename replaces a symlink; it does not follow one.
 */
function openExclusiveTokenTemp(tmp: string): number {
  try {
    return openSync(tmp, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const st = lstatSync(tmp);
    if (!st.isFile() && !st.isSymbolicLink()) throw err;
    unlinkSync(tmp);
    return openSync(tmp, "wx", 0o600);
  }
}

function writeControlTokenAtomic(filePath: string, token: string): void {
  const tmp = path.join(
    path.dirname(filePath),
    `${CONTROL_TOKEN_FILENAME}.${process.pid}.tmp`,
  );
  const fd = openExclusiveTokenTemp(tmp);
  try {
    writeFileSync(fd, token, { encoding: "utf8" });
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the rename error is the one that matters
    }
    throw err;
  }
}

/**
 * Control-token generation is off unless `STAGEFLOW_REQUIRE_CONTROL_TOKEN` is
 * `1`/`true` or `$STAGEFLOW_HOME/config.yaml` sets `require_control_token: true`.
 * Env wins over the file. An explicit `STAGEFLOW_CONTROL_TOKEN` / `_FILE` / named
 * token is separate: that secret is used whether or not generation is on.
 */
export function controlTokenRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.STAGEFLOW_REQUIRE_CONTROL_TOKEN;
  if (raw !== undefined) return parseBool(raw, "STAGEFLOW_REQUIRE_CONTROL_TOKEN");
  const home = resolveControlTokenHome(env);
  if (home === undefined) return false;
  const configFilePath = path.join(home, "config.yaml");
  if (!existsSync(configFilePath)) return false;
  return loadHostConfig({ env, homeDir: home, configFilePath }).requireControlToken;
}

export function generationOverridesUnauthenticatedBind(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.STAGEFLOW_REQUIRE_CONTROL_TOKEN;
  return raw !== undefined && parseBool(raw, "STAGEFLOW_REQUIRE_CONTROL_TOKEN");
}

/**
 * When generation is on and the operator did not set a control token, reuse
 * `$STAGEFLOW_HOME/control-token` if it is a regular 0600 file owned by this
 * user and the token is valid. Otherwise mint a token in memory. The file is
 * written by `commitHostControlToken` after listen succeeds, so a failed bind
 * does not replace the live Host's token. Generation is off by default.
 * `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` stays an explicit opt-in to start
 * with no token, including when generation is on through the config file.
 * `STAGEFLOW_REQUIRE_CONTROL_TOKEN` set to true in the environment wins over it.
 */
export function ensureHostControlToken(
  env: NodeJS.ProcessEnv = process.env,
): EnsuredHostControlToken {
  if (
    operatorSetControlToken(env) ||
    (env.STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND === "1" &&
      !generationOverridesUnauthenticatedBind(env)) ||
    !controlTokenRequired(env)
  ) {
    return { generated: false };
  }
  const home = controlTokenDirectory(env);
  const filePath = path.join(home, CONTROL_TOKEN_FILENAME);
  const existing = readReusableControlToken(filePath);
  if (existing !== undefined && "token" in existing) {
    env.STAGEFLOW_CONTROL_TOKEN_FILE = filePath;
    return { generated: false, token: existing.token, filePath };
  }
  if (existing !== undefined) {
    console.error(`Ignoring ${filePath}: ${existing.reason}. A new token was created.`);
  }
  const token = randomBytes(32).toString("hex");
  return { generated: true, token, filePath, pendingWrite: true };
}

/** Persist a minted token. No-op when this process reused a file or the operator set one. */
export function commitHostControlToken(
  ensured: EnsuredHostControlToken,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!ensured.pendingWrite || ensured.token === undefined || ensured.filePath === undefined) {
    return;
  }
  createOwnerOnlyDirectory(path.dirname(ensured.filePath));
  writeControlTokenAtomic(ensured.filePath, ensured.token);
  delete env.STAGEFLOW_CONTROL_TOKEN;
  env.STAGEFLOW_CONTROL_TOKEN_FILE = ensured.filePath;
  ensured.pendingWrite = false;
}

/** Two paths name the same file: same device and inode, else the same real path. */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.dev === sb.dev && sa.ino === sb.ino) return true;
  } catch {
    // fall through to path comparison
  }
  const real = (value: string) => {
    try {
      return realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  return real(a) === real(b);
}

/** Every file the operator pointed a token variable at: the drive and read `_FILE`s and each named `_FILE`. */
function operatorTokenFiles(env: NodeJS.ProcessEnv): string[] {
  const files = [env.STAGEFLOW_CONTROL_TOKEN_FILE, env.STAGEFLOW_READ_TOKEN_FILE];
  for (const named of listNamedControlTokenEnvKeys(env)) {
    if (named.isFile) files.push(env[named.envKey]);
  }
  return files.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

/** Token values the operator set, from plain variables and from the files they named. */
function operatorTokenValues(env: NodeJS.ProcessEnv): Set<string> {
  const values = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) values.add(trimmed);
  };
  add(env.STAGEFLOW_CONTROL_TOKEN);
  add(env.STAGEFLOW_READ_TOKEN);
  for (const named of listNamedControlTokenEnvKeys(env)) {
    if (!named.isFile) add(env[named.envKey]);
  }
  for (const file of operatorTokenFiles(env)) {
    try {
      add(readFileSync(file, "utf8"));
    } catch {
      // unreadable: nothing to compare
    }
  }
  return values;
}

/**
 * When the operator set their own token, move a token file a previous start generated out of the way, so the CLI
 * does not keep sending a token this Host no longer accepts. Never touches a file the operator named in any token
 * variable (by inode or real path, symlinked spellings included) or a file holding a token the operator set. The
 * file is renamed to `control-token.retired`, not deleted. Failures are reported, never thrown.
 */
export function retireGeneratedControlToken(
  ensured: EnsuredHostControlToken,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    if (ensured.generated || ensured.pendingWrite || ensured.filePath !== undefined) return;
    if (!operatorSetControlToken(env)) return;
    const filePath = path.join(controlTokenDirectory(env), CONTROL_TOKEN_FILENAME);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (!stat.isSymbolicLink() && !stat.isFile()) return;
    if (operatorTokenFiles(env).some((file) => sameFile(file, filePath))) return;
    let content: string | undefined;
    try {
      content = readFileSync(filePath, "utf8").trim();
    } catch {
      content = undefined;
    }
    if (content !== undefined && content.length > 0 && operatorTokenValues(env).has(content)) return;
    const retired = `${filePath}.retired`;
    renameSync(filePath, retired);
    console.error(
      `Moved ${filePath} to ${retired}: this Host uses the token you set, so the generated one is no longer valid.`,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown";
    console.error(`Could not retire the generated control token file (${code}). Remove it by hand if the CLI gets 401.`);
  }
}

/**
 * Lines printed once next to the listen URL. The token value is included only
 * when this process just minted it and `revealToken` is set. A reused file
 * prints the path only. Empty when the operator set the token.
 */
export function generatedControlTokenLines(
  ensured: EnsuredHostControlToken,
  options?: { revealToken?: boolean },
): readonly string[] {
  if (ensured.filePath === undefined) return [];
  if (options?.revealToken === true && ensured.generated && ensured.token !== undefined) {
    return [
      `Control token: ${ensured.token}`,
      `Control token file: ${ensured.filePath}`,
    ];
  }
  return [`Control token file: ${ensured.filePath}`];
}

/** Plain bearer for CLI→host calls. Drive preferred; read only for GET/HEAD. */
export function resolveClientBearerToken(
  method: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const driveRaw = readSecretFromEnvOrFile(env, "STAGEFLOW_CONTROL_TOKEN");
  if (driveRaw !== undefined) {
    return validateToken(driveRaw, "STAGEFLOW_CONTROL_TOKEN");
  }
  if (env[SF_STAGE_WORKER] !== "1" && controlTokenRequired(env)) {
    const installed = readInstalledControlToken(env);
    if (installed !== undefined && installed.length > 0) {
      return validateToken(installed, "STAGEFLOW_CONTROL_TOKEN");
    }
  }
  if (method === "GET" || method === "HEAD") {
    const readRaw = readSecretFromEnvOrFile(env, "STAGEFLOW_READ_TOKEN");
    if (readRaw !== undefined) {
      return validateToken(readRaw, "STAGEFLOW_READ_TOKEN");
    }
  }
  return undefined;
}

/** Where the CLI's bearer for `method` comes from, for a 401 message. Names variables and paths, never the token. */
export function describeClientTokenSource(
  method: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.STAGEFLOW_CONTROL_TOKEN?.trim()) return "STAGEFLOW_CONTROL_TOKEN";
  const file = env.STAGEFLOW_CONTROL_TOKEN_FILE?.trim();
  if (file) return `STAGEFLOW_CONTROL_TOKEN_FILE (${file})`;
  const home = resolveControlTokenHome(env);
  if (env[SF_STAGE_WORKER] !== "1" && home !== undefined && controlTokenRequired(env)) {
    const installed = path.join(home, CONTROL_TOKEN_FILENAME);
    try {
      lstatSync(installed);
      return installed;
    } catch {
      // no installed file
    }
  }
  if ((method === "GET" || method === "HEAD") && (env.STAGEFLOW_READ_TOKEN?.trim() || env.STAGEFLOW_READ_TOKEN_FILE?.trim())) {
    return "STAGEFLOW_READ_TOKEN";
  }
  return "no token";
}

export function clientAuthorizationHeaders(
  method: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const token = resolveClientBearerToken(method, env);
  if (token === undefined) return {};
  return { Authorization: `Bearer ${token}` };
}

export function hasDriveToken(tokens: ControlTokens): boolean {
  return tokens.driveDigest !== undefined || tokens.namedDrive.length > 0;
}

export function hasAnyToken(tokens: ControlTokens): boolean {
  return (
    tokens.driveDigest !== undefined ||
    tokens.readDigest !== undefined ||
    tokens.namedDrive.length > 0
  );
}

export function isLoopbackBind(bind: string): boolean {
  const normalized = bind.startsWith("[") && bind.endsWith("]")
    ? bind.slice(1, -1)
    : bind;
  return isLoopbackHostname(normalized);
}

export function refuseBindMessage(bind: string): string {
  return `Refusing to start: Stageflow is configured to bind ${bind}, which is reachable from outside this
machine, but no control token is set.

Anyone who can reach this port could start a pipeline run, and pipeline stages execute arbitrary
shell commands with this process's environment — including provider API keys.

Set one of:
  STAGEFLOW_CONTROL_TOKEN=<at least 32 characters>
  STAGEFLOW_CONTROL_TOKEN_FILE=/path/to/secret
  STAGEFLOW_CONTROL_TOKEN_<NAME>=<at least 32 characters>
  STAGEFLOW_REQUIRE_CONTROL_TOKEN=1
  require_control_token: true    (in $STAGEFLOW_HOME/config.yaml)

Or bind to loopback instead:
  --host 127.0.0.1   (or unset STAGEFLOW_BIND)

Or, only when the published port stays on this machine:
  STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1`;
}

export function assertBindAllowed(
  bind: string,
  tokens: ControlTokens,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND === "1") return;
  if (!isLoopbackBind(bind) && !hasDriveToken(tokens)) {
    throw new BindRefusedError(refuseBindMessage(bind));
  }
}

export class BindRefusedError extends Error {
  declare readonly _tag: "BindRefusedError";
  readonly exitCode = 1;
  constructor(message: string) {
    super(message);
    this.name = "BindRefusedError";
  }
}

defineErrorTag(BindRefusedError, "BindRefusedError");

/**
 * `POST /api/triggers/:id/webhook` is exempt from bearer auth: an external
 * webhook sender can't present Stageflow's own control token, and the route
 * authenticates the request itself via per-trigger HMAC signature
 * verification instead. It still goes through `assertAllowedHttpAccess`
 * (loopback/allowed-hosts gating) the same as every other `/api/*` route —
 * only the bearer-token requirement is carved out here.
 */
function isTriggerWebhookRoute(method: string, pathname: string): boolean {
  return method === "POST" && /^\/api\/triggers\/[^/]+\/webhook$/.test(pathname);
}

/** Agent webhooks authenticate by the provider's own signature against the connection's inbound secret. */
function isAgentInboundRoute(method: string, pathname: string): boolean {
  return method === "POST" && /^\/api\/agent-inbound\/(?:[0-9a-f]{32}\/)?[^/]+$/.test(pathname);
}

/**
 * Live view routes authenticate themselves: the ticket route checks the bearer
 * scope for the requested mode, and the browser's event stream and input posts
 * carry a ticket-derived cookie instead of a bearer token.
 */
function isLiveViewRoute(pathname: string): boolean {
  return matchLiveViewRoute(pathname) !== null;
}

/** Connections, secrets and Host maintenance: nothing about them is readable or writable below `manage`. */
const MANAGE_ROUTES: readonly RegExp[] = [
  /^\/api\/connections(\/|$)/,
  /^\/api\/email\/accounts(\/|$)/,
  /^\/api\/mcp-secrets(\/|$)/,
  /^\/api\/providers\/[^/]+\/(login|logout)(\/|$)/,
  /^\/api\/(backup|archive|update|restore)(\/|$)/,
];

/** MCP servers, A2A callers, consumer identity, saved logins and Host settings: reading is `read`, changing is `manage`. */
const MANAGE_CHANGES: readonly RegExp[] = [
  /^\/api\/project-mcp(\/|$)/,
  /^\/api\/a2a(\/|$)/,
  /^\/api\/identity(\/|$)/,
  /^\/api\/browser\/profiles(\/|$)/,
  /^\/api\/settings$/,
  /^\/api\/telemetry(\/|$)/,
];

export function requiredScopeFor(
  method: string,
  pathname: string,
): ControlScope | null {
  // The token needed to open `/mcp`, as before: the read token cannot. An actor may still narrow a session to
  // `read`, and each tool asks for its own scope (`mcpToolScope`).
  if (pathname === "/mcp") return "drive";
  if (!pathname.startsWith("/api/")) return null;
  if (isTriggerWebhookRoute(method, pathname)) return null;
  if (isAgentInboundRoute(method, pathname)) return null;
  if (pathname.startsWith("/api/public/chat/")) return null;
  if (isLiveViewRoute(pathname)) return null;
  if (isEvalInternalPath(pathname)) return null;
  if (MANAGE_ROUTES.some((route) => route.test(pathname))) return "manage";
  if (method === "GET" || method === "HEAD") return "read";
  if (MANAGE_CHANGES.some((route) => route.test(pathname))) return "manage";
  return "drive";
}

/**
 * Digest once; timingSafeEqual against every loaded digest (no early-return oracle).
 * Named control tokens are drive-only; READ stays the singular global token.
 */
export function authenticateBearer(
  tokens: ControlTokens,
  authorization: string | undefined,
): BearerAuth | undefined {
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  if (!match) return undefined;
  const hash = digest(match[1]!);

  type Candidate = { scope: TokenKind; caller_id: string; digest: Buffer };
  const candidates: Candidate[] = [];
  if (tokens.driveDigest) {
    candidates.push({
      scope: "drive",
      caller_id: DEFAULT_CALLER_ID,
      digest: tokens.driveDigest,
    });
  }
  if (tokens.readDigest) {
    candidates.push({
      scope: "read",
      caller_id: DEFAULT_CALLER_ID,
      digest: tokens.readDigest,
    });
  }
  for (const named of tokens.namedDrive) {
    candidates.push({
      scope: "drive",
      caller_id: named.caller_id,
      digest: named.digest,
    });
  }

  let matched: BearerAuth | undefined;
  for (const candidate of candidates) {
    if (timingSafeEqual(candidate.digest, hash)) {
      matched = { scope: candidate.scope, caller_id: candidate.caller_id };
    }
  }
  return matched;
}

/** The control token and named tokens may do everything; the read token reads. */
export function tokenAccessScope(kind: TokenKind): ControlScope {
  return kind === "drive" ? "manage" : "read";
}

export type EnforceBearerResult =
  | { ok: true; auth: BearerAuth | undefined }
  | { ok: false };

export function enforceBearerAuth(
  tokens: ControlTokens,
  req: IncomingMessage,
  res: ServerResponse,
  required: ControlScope,
  denied?: { body: Record<string, unknown> },
): EnforceBearerResult {
  if (!hasAnyToken(tokens)) return { ok: true, auth: undefined };
  const granted = authenticateBearer(tokens, req.headers.authorization);
  if (granted === undefined) {
    const payload = JSON.stringify({ error: "Unauthorized" });
    res.writeHead(401, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
      "WWW-Authenticate": "Bearer",
    });
    res.end(payload);
    return { ok: false };
  }
  if (!scopeAllows(tokenAccessScope(granted.scope), required)) {
    const payload = JSON.stringify({ ...insufficientScopeBody(required), ...denied?.body });
    res.writeHead(403, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
    return { ok: false };
  }
  return { ok: true, auth: granted };
}
