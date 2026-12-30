import { AsyncLocalStorage } from "node:async_hooks";
import { OwnerScopeError, type OwnerScope } from "./ownerScope.js";

const storage = new AsyncLocalStorage<OwnerScope>();

export function runWithOwner<T>(owner: OwnerScope, fn: () => T): T {
  return storage.run(owner, fn);
}

export function getRequestOwner(): OwnerScope {
  const owner = storage.getStore();
  if (owner === undefined) {
    throw new OwnerScopeError("OWNER_SCOPE_MISSING");
  }
  return owner;
}

/** The request's owner, or `fallback` for work no request started (boot recovery, timers, listeners). */
export function requestOwnerOr(fallback: OwnerScope): OwnerScope {
  return storage.getStore() ?? fallback;
}

/** The request's owner, or `undefined` for work no request started. */
export function currentOwner(): OwnerScope | undefined {
  return storage.getStore();
}
