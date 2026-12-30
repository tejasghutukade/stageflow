import { currentOwner } from "./context.js";

/** Owner ids of the Hosts in this process. Work for any other owner keeps to that owner's catalog roots. */
const hostOwnerIds = new Set<string>();

export function noteHostOwner(id: string): void {
  hostOwnerIds.add(id);
}

/**
 * True when the current work serves an owner other than a Host owner. Catalog paths are then held inside their
 * root after links are followed. A single-owner Host is never confined.
 */
export function isConfinedOwner(): boolean {
  const owner = currentOwner();
  return owner !== undefined && hostOwnerIds.size > 0 && !hostOwnerIds.has(owner.id);
}
