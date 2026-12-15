import type { ServerResponse } from "node:http";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { OwnerResolveInput, OwnerResolver } from "../owner/resolve.js";

/** The request's owner, or undefined after answering `401 owner_required` when the resolver refuses it. */
export async function resolveRequestOwner(
  resolver: OwnerResolver,
  input: OwnerResolveInput,
  res: ServerResponse,
): Promise<OwnerScope | undefined> {
  const owner = await resolver(input);
  if (owner !== undefined) return owner;
  if (!res.headersSent) {
    res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "No owner for this request", code: "owner_required" }));
  }
  return undefined;
}
