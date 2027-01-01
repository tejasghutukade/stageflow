import { AsyncLocalStorage } from "node:async_hooks";
import { OwnerScopeError, type OwnerScope } from "./ownerScope.js";

/** What the current work serves: the request's owner, and the Host owner of the Host serving it. */
const storage = new AsyncLocalStorage<{ owner?: OwnerScope; hostOwnerId?: string; workshop?: WorkshopRoots }>();

/** For an owner held to its roots: the folders its Workshop state may be tied to, and the one a new build takes. */
export type WorkshopRoots = { folders: readonly string[]; tie?: string };

export function runWithOwner<T>(owner: OwnerScope, fn: () => T): T {
  return storage.run({ ...storage.getStore(), owner }, fn);
}

/** Runs `fn`, and the listeners and timers it starts, as work of the Host whose Host owner is `hostOwner`. */
export function runInHost<T>(hostOwner: OwnerScope, fn: () => T): T {
  return storage.run({ ...storage.getStore(), hostOwnerId: hostOwner.id }, fn);
}

/**
 * True when the work serves an owner (`of`, else the current one) other than the serving Host's owner. Catalog paths
 * are then held inside their root after links are followed, and the Host's environment and secret files are not used
 * for it. A single-owner Host is never confined.
 */
export function isConfinedOwner(of?: OwnerScope): boolean {
  const { owner, hostOwnerId } = storage.getStore() ?? {};
  const id = of?.id ?? owner?.id;
  return id !== undefined && hostOwnerId !== undefined && id !== hostOwnerId;
}

/** The serving Host's owner id, to hand to a child process that runs its work. Undefined outside a Host. */
export function servingHostOwnerId(): string | undefined {
  return storage.getStore()?.hostOwnerId;
}

export function runWithWorkshopRoots<T>(workshop: WorkshopRoots, fn: () => T): T {
  return storage.run({ ...storage.getStore(), workshop }, fn);
}

export function workshopRoots(): WorkshopRoots {
  return storage.getStore()?.workshop ?? { folders: [] };
}

/** The project this request's Workshop turn works in: a build it starts is tied to it. */
export function tieWorkshopBuilds(projectRoot: string): void {
  const { workshop } = storage.getStore() ?? {};
  if (workshop) workshop.tie = projectRoot;
}

export function getRequestOwner(): OwnerScope {
  const owner = storage.getStore()?.owner;
  if (owner === undefined) {
    throw new OwnerScopeError("OWNER_SCOPE_MISSING");
  }
  return owner;
}

/** `id` under the current owner: a key for in-memory state, so two owners' equal ids stay apart. */
export function ownerKeyed(id: string): string {
  return `${storage.getStore()?.owner?.id ?? ""}\n${id}`;
}

/** The request's owner, or `fallback` for work no request started (boot recovery, timers, listeners). */
export function requestOwnerOr(fallback: OwnerScope): OwnerScope {
  return storage.getStore()?.owner ?? fallback;
}
