import type { IncomingMessage } from "node:http";
import type { CallerSurface } from "../server/requestAuthContext.js";
import { isControlScope, type Actor } from "./access.js";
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
 *
 * It may answer `{ owner, actor }` to say who is asking. The actor's scope only narrows what the request's token
 * allows. A plain owner keeps the token's scope. `trigger`, `schedule` and `system` work has no actor.
 */
export type OwnerResolver = (input: OwnerResolveInput) => OwnerAnswer | undefined | Promise<OwnerAnswer | undefined>;

export type OwnerAnswer = OwnerScope | { owner: OwnerScope; actor?: Actor };

export type ResolvedOwner = { owner: OwnerScope; actor?: Actor };

/** The resolver's answer in one shape. An actor without an id or a known scope refuses the request. */
export async function resolveOwnerAndActor(resolver: OwnerResolver, input: OwnerResolveInput): Promise<ResolvedOwner | undefined> {
  const answer = await resolver(input);
  if (answer === undefined) return undefined;
  if (!("owner" in answer)) return { owner: answer };
  const { owner, actor } = answer;
  if (actor === undefined) return { owner };
  if (typeof actor?.id !== "string" || actor.id === "" || !isControlScope(actor.scope)) return undefined;
  return { owner, actor: { id: actor.id, ...(typeof actor.name === "string" ? { name: actor.name } : {}), scope: actor.scope } };
}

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
  const resolved = await resolveOwnerAndActor(resolver, input);
  if (resolved === undefined) throw new OwnerRequiredError(input.surface);
  return resolved.owner;
}
