import type { OwnerRoots } from "../agents/ownerRoots.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";

/** Whose catalog roots are whose, on the Host that serves a store. A store with no Host (the CLI's) has none. */
const policies = new WeakMap<object, OwnerRoots>();

export function bindCatalogPolicy(store: object, ownerRoots: OwnerRoots): void {
  policies.set(store, ownerRoots);
}

export function catalogPolicy(store: RunStore): OwnerRoots | undefined {
  return policies.get(store);
}

/**
 * For an owner other than the Host owner, refuses a task checkout outside the roots it may write; `undefined` when
 * the owner is not held to roots. A worktree checkout is made beside the project folder, so it is refused outright.
 */
export function checkoutPermit(store: RunStore, owner: OwnerScope): CheckoutPermit | undefined {
  const policy = catalogPolicy(store);
  if (!policy || policy.isHost(owner)) return undefined;
  return async (folder) => {
    if (folder === undefined) throw new Error("This owner cannot use a worktree checkout; name a folder inside its own project");
    if (!(await policy.ownsFolder(owner, folder))) throw new Error("Checkout path is not inside a folder this owner may write");
  };
}

/** Asked with the checkout folder, or with nothing for a worktree the run would create. Throws to refuse. */
export type CheckoutPermit = (folder: string | undefined) => Promise<void>;
