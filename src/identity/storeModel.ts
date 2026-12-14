import { z } from "zod";
import { ConsumerAccessError, type ChannelAssurance, type ChannelProvider, type ConsumerPermission, type ConsumerScope } from "./types.js";

export const OIDC_ISSUER_CHECKS = [
  "HTTPS issuer",
  "Discovery, keys, and token URLs stay on the issuer origin",
  "ID token signature is verified",
  "Subject claim must be sub",
  "Callback must be this Host's /api/public/chat/:slug/oidc/callback",
] as const;
export const LOCAL_REVOCATION_NOTE = "Local revoke is immediate. Upstream removal is not detected.";
export const CONNECTED_REVOCATION_NOTE = "Upstream removal blocks the next protected action.";
export const DEFAULT_OIDC_FRESHNESS_MS = 300_000;
export const SERVICE_SESSION_MS = 5 * 60 * 1000;

export const permissionSchema = z.strictObject({
  scope: z.enum(["own", "assigned", "selected", "workspace"]),
  agents: z.array(z.string().min(1)).min(1),
  actions: z.array(z.enum(["order:read", "order:list", "account:read", "conversation:use"])).min(1),
  resources: z.array(z.string().min(1)).optional(),
});

export type HandoffConnection = {
  id: string;
  issuer: string;
  agentId: string;
  audience: string;
  publicJwks: { keys: Record<string, unknown>[] };
  algorithms: Array<"RS256" | "ES256" | "EdDSA">;
};

export type OidcSigningAlgorithm = "RS256" | "ES256" | "EdDSA";

export type OidcConnection = {
  id: string;
  issuer: string;
  clientId: string;
  agentId: string;
  redirectUri: string;
  algorithms: OidcSigningAlgorithm[];
  subjectClaim: "sub";
  status: "draft" | "validated" | "active" | "disabled";
};

export type OidcStored = OidcConnection & {
  kind: "oidc";
  tested?: boolean;
  freshnessMs?: number;
  revocationUrl?: string | null;
};

export type ConsumerConnectionView = {
  id: string;
  kind: "handoff" | "oidc" | "service" | "channel";
  active: boolean;
  status: "draft" | "validated" | "active" | "disabled";
  callbackPath: string | null;
  issuer: string | null;
  issuerChecks: string[];
  upstreamRevocation: "connected" | "local_only";
  upstreamNote: string;
  agentId: string | null;
  audience: string | null;
  tested: boolean;
  channelConnectionId: string | null;
  provider: string | null;
  assurance: ChannelAssurance | null;
};

export type ConsumerAssignmentView = {
  id: string;
  connectionId: string;
  subject: string;
  accountId: string;
  scope: ConsumerScope;
  resources: string[] | null;
  agents: string[];
  revision: number;
  active: boolean;
};

export type ConsumerAuditView = {
  at: number;
  principalId: string | null;
  conversationId: string | null;
  outcome: "allow" | "deny";
  reason: string;
};

export type SessionProtection = {
  kind: "handoff" | "oidc" | "service" | "channel";
  connectionId: string;
  issuer: string | null;
  evidenceAt: number | null;
  freshnessMs: number;
  revocationUrl: string | null;
  hasRefresh: boolean;
  assurance: ChannelAssurance | null;
};

export type ChannelConnectionRecord = {
  id: string;
  channelConnectionId: string;
  agentId: string;
  provider: ChannelProvider;
  assurance: ChannelAssurance;
  unmappedReply: string;
  permission: ConsumerPermission;
  active: boolean;
};

export const CHANNEL_PROVIDERS: readonly ChannelProvider[] = ["imessage", "telegram", "agentmail", "email"];

export function validClientSecret(value: string): boolean {
  return value.length >= 16 && value.length <= 512 && !/[\r\n]/.test(value);
}

export function validFreshness(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 86_400_000;
}

export function connectionId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ConsumerAccessError("identity.setup_required");
  return id;
}

export function publicOidc(config: OidcStored): OidcConnection {
  return {
    id: config.id, issuer: config.issuer, clientId: config.clientId, agentId: config.agentId, redirectUri: config.redirectUri,
    algorithms: config.algorithms, subjectClaim: "sub", status: config.status,
  };
}

export function readChannel(config: string, active: boolean): ChannelConnectionRecord | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(config) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (parsed.kind !== "channel") return undefined;
  const provider = parsed.provider;
  if (provider !== "imessage" && provider !== "telegram" && provider !== "agentmail" && provider !== "email") return undefined;
  const assurance = parsed.assurance === "address_only" || parsed.assurance === "provider_verified" ? parsed.assurance : undefined;
  const permission = permissionSchema.safeParse(parsed.permission);
  if (!assurance || !permission.success || typeof parsed.id !== "string" || typeof parsed.channelConnectionId !== "string"
    || typeof parsed.agentId !== "string" || typeof parsed.unmappedReply !== "string") return undefined;
  return {
    id: parsed.id, channelConnectionId: parsed.channelConnectionId, agentId: parsed.agentId, provider, assurance,
    unmappedReply: parsed.unmappedReply, permission: permission.data, active,
  };
}

export function connectionView(row: { id: string; config: string; active: number }): ConsumerConnectionView {
  const config = JSON.parse(row.config) as Record<string, unknown>;
  const kind = config.kind === "oidc" || config.kind === "service" || config.kind === "channel" ? config.kind : "handoff";
  const stored = config.status;
  let status: ConsumerConnectionView["status"] = stored === "draft" || stored === "validated" || stored === "active" || stored === "disabled"
    ? stored : row.active === 1 ? "active" : "disabled";
  if (row.active !== 1 && (status === "active" || kind !== "oidc")) status = "disabled";
  let callbackPath: string | null = null;
  if (kind === "oidc" && typeof config.redirectUri === "string") {
    try { callbackPath = new URL(config.redirectUri).pathname; } catch { callbackPath = null; }
  }
  const connected = typeof config.revocationUrl === "string" && config.revocationUrl.length > 0;
  return {
    id: row.id, kind, active: row.active === 1, status, callbackPath,
    issuer: kind === "service" || typeof config.issuer !== "string" ? null : config.issuer,
    issuerChecks: kind === "oidc" ? [...OIDC_ISSUER_CHECKS] : [],
    upstreamRevocation: connected ? "connected" : "local_only",
    upstreamNote: connected ? CONNECTED_REVOCATION_NOTE : LOCAL_REVOCATION_NOTE,
    agentId: typeof config.agentId === "string" ? config.agentId : null,
    audience: typeof config.audience === "string" ? config.audience : null,
    tested: config.tested === true,
    channelConnectionId: typeof config.channelConnectionId === "string" ? config.channelConnectionId : null,
    provider: typeof config.provider === "string" ? config.provider : null,
    assurance: config.assurance === "provider_verified" || config.assurance === "address_only" ? config.assurance : null,
  };
}
