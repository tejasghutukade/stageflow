import type { OwnerRoots } from "../agents/ownerRoots.js";
import type { RunStore } from "../runstore/port.js";

/** Whose catalog roots are whose, on the Host that serves a store. A store with no Host (the CLI's) has none. */
const policies = new WeakMap<object, OwnerRoots>();

export function bindCatalogPolicy(store: object, ownerRoots: OwnerRoots): void {
  policies.set(store, ownerRoots);
}

export function catalogPolicy(store: RunStore): OwnerRoots | undefined {
  return policies.get(store);
}
