import type { OwnerScope } from "../../owner/ownerScope.js";
import { ownerSecretsDirName } from "../../secrets/fileSecretSource.js";

/**
 * The URL segment that names an owner other than the Host owner in its agents' webhook URLs
 * (`/api/agent-inbound/<key>/<connection id>`): a digest of the owner id, so the id itself is never in a URL.
 */
export function agentInboundOwnerKey(owner: OwnerScope): string {
  return ownerSecretsDirName(owner);
}

/** The webhook URL path of `owner`'s connection: the Host owner's has no owner key, as before. */
export function agentInboundPath(owner: OwnerScope, connectionId: string, isHostOwner: boolean): string {
  const connection = encodeURIComponent(connectionId);
  return isHostOwner ? `/api/agent-inbound/${connection}` : `/api/agent-inbound/${agentInboundOwnerKey(owner)}/${connection}`;
}

const HOST_PATH = /^\/api\/agent-inbound\/([^/]+)$/;
const OWNER_PATH = /^\/api\/agent-inbound\/([0-9a-f]{32})\/([^/]+)$/;

/** Reads an agent webhook path: the connection id, and the owner key for an owner other than the Host owner. */
export function matchAgentInboundPath(pathname: string): { ownerKey?: string; connectionId: string } | undefined {
  const owned = OWNER_PATH.exec(pathname);
  if (owned) return { ownerKey: owned[1]!, connectionId: decode(owned[2]!) };
  const host = HOST_PATH.exec(pathname);
  return host ? { connectionId: decode(host[1]!) } : undefined;
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
