import { AsyncLocalStorage } from "node:async_hooks";
import { OwnerScopeError, type OwnerScope } from "./ownerScope.js";

/** What the current work serves: the request's owner, and the Host owner of the Host serving it. */
const storage = new AsyncLocalStorage<{ owner?: OwnerScope; hostOwnerId?: string }>();

export function runWithOwner<T>(owner: OwnerScope, fn: () => T): T {
  return storage.run({ ...storage.getStore(), owner }, fn);
}

/** Runs `fn`, and the listeners and timers it starts, as work of the Host whose Host owner is `hostOwner`. */
export function runInHost<T>(hostOwner: OwnerScope, fn: () => T): T {
  return storage.run({ ...storage.getStore(), hostOwnerId: hostOwner.id }, fn);
}

/**
 * True when the current work serves an owner other than the serving Host's owner. Catalog paths are then held inside
 * their root after links are followed. A single-owner Host is never confined.
 */
export function isConfinedOwner(): boolean {
  const { owner, hostOwnerId } = storage.getStore() ?? {};
  return owner !== undefined && hostOwnerId !== undefined && owner.id !== hostOwnerId;
}

export function getRequestOwner(): OwnerScope {
  const owner = storage.getStore()?.owner;
  if (owner === undefined) {
    throw new OwnerScopeError("OWNER_SCOPE_MISSING");
  }
  return owner;
}

/** The request's owner, or `fallback` for work no request started (boot recovery, timers, listeners). */
export function requestOwnerOr(fallback: OwnerScope): OwnerScope {
  return storage.getStore()?.owner ?? fallback;
}
