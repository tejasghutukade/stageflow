import { AsyncLocalStorage } from "node:async_hooks";
import { LOCAL_OWNER, OwnerScopeError, type OwnerScope } from "./ownerScope.js";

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

/**
 * The request's owner; outside a request (Host startup, background sweeps, an in-process tool call) the local
 * owner, which is the only owner a Host serves today.
 */
export function currentOwner(): OwnerScope {
  return storage.getStore() ?? LOCAL_OWNER;
}
