import { AsyncLocalStorage } from "node:async_hooks";

/** What a caller may do, lowest first. Each scope includes the ones before it. */
export type ControlScope = "read" | "drive" | "manage";

/** The person behind a request, as the owner resolver names them. Their scope only narrows the token's. */
export type Actor = { id: string; name?: string; scope: ControlScope };

export type Access = { scope: ControlScope; actor?: Actor };

const RANK: Record<ControlScope, number> = { read: 0, drive: 1, manage: 2 };

export function isControlScope(value: unknown): value is ControlScope {
  return typeof value === "string" && Object.hasOwn(RANK, value);
}

export function scopeAllows(granted: ControlScope, required: ControlScope): boolean {
  return RANK[granted] >= RANK[required];
}

export function narrowerScope(a: ControlScope, b: ControlScope): ControlScope {
  return RANK[a] <= RANK[b] ? a : b;
}

const storage = new AsyncLocalStorage<Access>();

export function runWithAccess<T>(access: Access, fn: () => T): T {
  return storage.run(access, fn);
}

/** For background work: it has no actor and no request limits it, even when a request's work started it. */
export function runWithoutAccess<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** False for work no request limits: background turns, anonymous public chat, channel messages and the CLI. */
export function hasAccessContext(): boolean {
  return storage.getStore() !== undefined;
}

/** The current request's limit. Work no request limits (CLI, background) may do everything. */
export function requestAccess(): Access {
  return storage.getStore() ?? { scope: "manage" };
}

export function callerMay(required: ControlScope): boolean {
  return scopeAllows(requestAccess().scope, required);
}

export function insufficientScopeBody(required: ControlScope): { error: string; code: string; required_scope: ControlScope } {
  return { error: "insufficient_scope", code: "insufficient_scope", required_scope: required };
}
