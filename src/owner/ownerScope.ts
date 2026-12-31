declare const ownerBrand: unique symbol;

export type OwnerScope = { readonly id: string; readonly [ownerBrand]: true };

const OWNER_ID = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export class OwnerScopeError extends Error {
  readonly code: "OWNER_SCOPE_INVALID" | "OWNER_SCOPE_MISSING";

  constructor(code: "OWNER_SCOPE_INVALID" | "OWNER_SCOPE_MISSING", message?: string) {
    super(message ?? code);
    this.name = "OwnerScopeError";
    this.code = code;
  }
}

export function ownerScope(id: string): OwnerScope {
  if (!OWNER_ID.test(id)) {
    throw new OwnerScopeError("OWNER_SCOPE_INVALID");
  }
  return Object.freeze({ id }) as OwnerScope;
}

export const LOCAL_OWNER: OwnerScope = ownerScope("local");

export function sameOwner(a: OwnerScope, b: OwnerScope): boolean {
  return a.id === b.id;
}

/** True for the local owner, whose console MCP servers, sign-ins and files are the Host's own. */
export function isLocalOwner(owner: OwnerScope): boolean {
  return sameOwner(owner, LOCAL_OWNER);
}
