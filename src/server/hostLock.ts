import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineErrorTag } from "../effect/errorTag.js";

export const HOST_LOCK_FILENAME = "host.lock";

/** How long a lock with no URL yet counts as a Host still booting. Older than this, it is stale. */
const BOOTING_GRACE_MS = 120_000;

export const HOST_LOCK_HEARTBEAT_MS = 2_000;
const STALE_HEARTBEATS = 3;
const MAX_HOLDER_HEARTBEAT_MS = HOST_LOCK_HEARTBEAT_MS * 5;
const OBSERVE_POLL_MS = 250;

type LockBody = {
  pid: number;
  hostname: string;
  startedAt: string;
  url?: string;
  instanceId?: string;
  heartbeatAt?: string;
  heartbeatIntervalMs?: number;
};

export class HostLockError extends Error {
  declare readonly _tag: "HostLockError";
  readonly code = "host_locked";
  constructor(
    readonly lockPath: string,
    readonly holder: LockBody,
  ) {
    const foreign = typeof holder.hostname === "string" && holder.hostname !== "" && holder.hostname !== os.hostname();
    super(
      `Another Stageflow Host is using this data directory (pid ${holder.pid}${foreign ? ` on ${holder.hostname}, another container or machine on the same volume` : ""}${holder.url ? `, ${holder.url}` : ", still starting"}). Stop it, or set STAGEFLOW_HOME to another directory.`,
    );
    this.name = "HostLockError";
  }
}

defineErrorTag(HostLockError, "HostLockError");

export type HostLock = {
  readonly path: string;
  /** Record where this Host listens, so a refused second start can name it. */
  setUrl(url: string): void;
  /** Remove the lock if this process still owns it. Safe to call more than once. */
  release(): void;
};

/** Hosts in this process share one lock per data directory (tests start several in-process). */
const held = new Map<string, { count: number; body: LockBody; timer?: NodeJS.Timeout }>();

function readLock(lockPath: string): LockBody | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockBody>;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
    return {
      pid: parsed.pid,
      hostname: typeof parsed.hostname === "string" ? parsed.hostname : "",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
      ...(typeof parsed.instanceId === "string" ? { instanceId: parsed.instanceId } : {}),
      ...(typeof parsed.heartbeatAt === "string" ? { heartbeatAt: parsed.heartbeatAt } : {}),
      ...(typeof parsed.heartbeatIntervalMs === "number" && parsed.heartbeatIntervalMs > 0
        ? { heartbeatIntervalMs: parsed.heartbeatIntervalMs }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A lock is live when its process exists on this machine and, if it recorded a URL, still answers there with
 * Stageflow's /livez. A lock with no URL is live only while it is younger than the boot grace period. This keeps a
 * lock left by a crashed Host (or a reused pid after a container restart) from blocking the next start.
 */
async function lockIsLive(
  lockPath: string,
  body: LockBody,
  probe: (url: string) => Promise<boolean>,
  now: number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (body.pid === process.pid && body.instanceId === undefined) return false;
  if (body.hostname !== "" && body.hostname !== os.hostname()) {
    if (body.url !== undefined && (await probe(body.url))) return true;
    return heartbeatAdvances(lockPath, body, sleep);
  }
  if (body.pid === process.pid) return false;
  if (!pidAlive(body.pid)) return false;
  if (body.url !== undefined) return probe(body.url);
  const started = Date.parse(body.startedAt);
  return Number.isFinite(started) && now - started < BOOTING_GRACE_MS;
}

async function heartbeatAdvances(
  lockPath: string,
  body: LockBody,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (body.heartbeatAt === undefined) return false;
  const windowMs =
    STALE_HEARTBEATS * Math.min(body.heartbeatIntervalMs ?? HOST_LOCK_HEARTBEAT_MS, MAX_HOLDER_HEARTBEAT_MS);
  const poll = Math.max(10, Math.min(OBSERVE_POLL_MS, Math.floor(windowMs / 6)));
  const deadline = Date.now() + windowMs;
  while (Date.now() < deadline) {
    await sleep(poll);
    const current = readLock(lockPath);
    if (current === undefined) return false;
    if (current.instanceId !== body.instanceId || current.heartbeatAt !== body.heartbeatAt) return true;
  }
  return false;
}

async function defaultProbe(url: string): Promise<boolean> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const res = await fetch(`${url}/livez`, { signal: ac.signal });
    if (res.status !== 200) return false;
    const body = (await res.json()) as { ok?: unknown; status?: unknown };
    return body.ok === true && body.status === "live";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function writeAtomic(lockPath: string, body: LockBody): void {
  const tmp = `${lockPath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(body), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, lockPath);
}

function writeExclusive(lockPath: string, body: LockBody): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeFileSync(fd, JSON.stringify(body), "utf8");
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Take `$STAGEFLOW_HOME/host.lock` before a Host touches the store: one Host per data directory, whatever port or
 * address it binds. Throws HostLockError when a live Host holds it; replaces a stale lock.
 */
export async function acquireHostLock(
  home: string,
  options: {
    probe?: (url: string) => Promise<boolean>;
    now?: () => number;
    heartbeatIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<HostLock> {
  const lockPath = path.join(path.resolve(home), HOST_LOCK_FILENAME);
  const probe = options.probe ?? defaultProbe;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HOST_LOCK_HEARTBEAT_MS;
  const existingHold = held.get(lockPath);
  if (existingHold !== undefined) {
    existingHold.count += 1;
    return handle(lockPath);
  }
  const body: LockBody = {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: new Date(now()).toISOString(),
    instanceId: randomUUID(),
    heartbeatAt: new Date(now()).toISOString(),
    heartbeatIntervalMs,
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (writeExclusive(lockPath, body)) {
      const hold: { count: number; body: LockBody; timer?: NodeJS.Timeout } = { count: 1, body };
      hold.timer = startHeartbeat(lockPath, hold, heartbeatIntervalMs, now);
      held.set(lockPath, hold);
      return handle(lockPath);
    }
    const current = readLock(lockPath);
    if (current !== undefined && (await lockIsLive(lockPath, current, probe, now(), sleep))) {
      throw new HostLockError(lockPath, current);
    }
    try {
      unlinkSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const current = readLock(lockPath);
  throw new HostLockError(lockPath, current ?? body);
}

function startHeartbeat(
  lockPath: string,
  hold: { body: LockBody },
  intervalMs: number,
  now: () => number,
): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      if (readLock(lockPath)?.instanceId !== hold.body.instanceId) return;
      hold.body = { ...hold.body, heartbeatAt: new Date(now()).toISOString() };
      writeAtomic(lockPath, hold.body);
    } catch {
      return;
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

function handle(lockPath: string): HostLock {
  let released = false;
  return {
    path: lockPath,
    setUrl(url: string) {
      const hold = held.get(lockPath);
      if (hold === undefined || hold.body.url !== undefined) return;
      hold.body = { ...hold.body, url };
      const onDisk = readLock(lockPath);
      if (onDisk?.instanceId !== hold.body.instanceId) return;
      writeAtomic(lockPath, hold.body);
    },
    release() {
      if (released) return;
      released = true;
      const hold = held.get(lockPath);
      if (hold === undefined) return;
      hold.count -= 1;
      if (hold.count > 0) return;
      held.delete(lockPath);
      clearInterval(hold.timer);
      if (readLock(lockPath)?.instanceId !== hold.body.instanceId) return;
      try {
        unlinkSync(lockPath);
      } catch {
        // already gone
      }
    },
  };
}

/** Remove every lock this process holds. Called on process exit so a normal shutdown never leaves one behind. */
export function releaseAllHostLocksSync(): void {
  for (const [lockPath, hold] of held) {
    held.delete(lockPath);
    clearInterval(hold.timer);
    if (readLock(lockPath)?.instanceId !== hold.body.instanceId) continue;
    try {
      unlinkSync(lockPath);
    } catch {
      // already gone
    }
  }
}

let exitHookInstalled = false;
export function installHostLockExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", releaseAllHostLocksSync);
}

export function resetHostLocksForTests(): void {
  for (const hold of held.values()) clearInterval(hold.timer);
  held.clear();
}
