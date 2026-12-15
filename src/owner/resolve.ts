import type { IncomingMessage } from "node:http";
import type { CallerSurface } from "../server/requestAuthContext.js";
import { LOCAL_OWNER, type OwnerScope } from "./ownerScope.js";

export type OwnerResolveInput = {
  surface: CallerSurface;
  /** The authenticated caller (control token caller id, A2A caller), or null. */
  callerId: string | null;
  /** The HTTP request, on surfaces that serve one (`rest`, `mcp`, `webhook`). */
  request?: IncomingMessage;
  /** The trigger that fires, on the `trigger` and `schedule` surfaces. */
  triggerId?: string;
};

/**
 * Who owns the work a request or trigger starts. Returning undefined refuses it: HTTP and `/mcp` answer
 * `401 owner_required`. `surface: "system"` asks for the owner of Host-level work no request starts (startup
 * sweeps, background recovery); a resolver that serves only tenants may refuse it.
 */
export type OwnerResolver = (input: OwnerResolveInput) => OwnerScope | undefined | Promise<OwnerScope | undefined>;

/** The default: every request belongs to the one local owner. */
export const localOwnerResolver: OwnerResolver = () => LOCAL_OWNER;

export class OwnerRequiredError extends Error {
  readonly code = "owner_required";

  constructor(surface: CallerSurface) {
    super(`no owner for this ${surface} request`);
    this.name = "OwnerRequiredError";
  }
}

/** The resolver's owner, or `OwnerRequiredError` when it refuses. */
export async function resolveOwnerOrThrow(resolver: OwnerResolver, input: OwnerResolveInput): Promise<OwnerScope> {
  const owner = await resolver(input);
  if (owner === undefined) throw new OwnerRequiredError(input.surface);
  return owner;
}
