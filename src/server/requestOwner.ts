import type { ServerResponse } from "node:http";
import { resolveOwnerAndActor, type OwnerResolveInput, type OwnerResolver, type ResolvedOwner } from "../owner/resolve.js";

/** The request's owner, or undefined after answering `401 owner_required` when the resolver refuses it. */
export async function resolveRequestOwner(
  resolver: OwnerResolver,
  input: OwnerResolveInput,
  res: ServerResponse,
): Promise<ResolvedOwner | undefined> {
  const resolved = await resolveOwnerAndActor(resolver, input);
  if (resolved !== undefined) return resolved;
  if (!res.headersSent) {
    res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "No owner for this request", code: "owner_required" }));
  }
  return undefined;
}
