import { randomBytes } from "node:crypto";
import { STEP_UP_LINK_MS, SIGNED_IN_ELEVATION_MS, stepUpReply } from "./assurance.js";
import type { IdentityAccess } from "./store.js";
import { ConsumerAccessError } from "./types.js";

export function buildStepUpPath(slug: string, token: string): string {
  return `/api/public/chat/${encodeURIComponent(slug)}/step-up?token=${encodeURIComponent(token)}`;
}

function originFromEnvValue(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  try {
    const url = new URL(value.trim());
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return undefined;
    if (url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function resolveStepUpOrigin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return originFromEnvValue(env.STAGEFLOW_PUBLIC_CHAT_URL) ?? originFromEnvValue(env.STAGEFLOW_PUBLIC_URL);
}

export function issueStepUp(
  store: IdentityAccess,
  input: { channelSessionId: string; agentId: string; accountId: string; principalId: string; slug: string },
  origin: string,
): { token: string; url: string; reply: string } {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = store.sync((logic) => logic.currentTime()) + STEP_UP_LINK_MS;
  store.sync((logic, owner) => logic.insertStepUp(owner, store.workspaceId, {
    token,
    channelSessionId: input.channelSessionId,
    agentId: input.agentId,
    accountId: input.accountId,
    principalId: input.principalId,
    expiresAt,
  }));
  store.sync((logic, owner) => logic.audit(owner, store.workspaceId, input.principalId, null, "allow", "step_up_issued"));
  const path = buildStepUpPath(input.slug, token);
  const absolute = `${origin}${path}`;
  return { token, url: absolute, reply: stepUpReply(absolute) };
}

export type StepUpOutcome = "completed" | "account_mismatch" | "expired";

export function tryCompleteStepUp(store: IdentityAccess, token: string, signedInAccountId: string): StepUpOutcome {
  const peeked = store.sync((logic, owner) => logic.peekStepUp(owner, store.workspaceId, token));
  if (!peeked) {
    store.sync((logic, owner) => logic.consumeStepUp(owner, store.workspaceId, token));
    return "expired";
  }
  if (peeked.accountId !== signedInAccountId) {
    store.sync((logic, owner) => logic.audit(owner, store.workspaceId, peeked.principalId, null, "deny", "step_up_denied_account_mismatch"));
    return "account_mismatch";
  }
  const row = store.sync((logic, owner) => logic.consumeStepUp(owner, store.workspaceId, token));
  if (!row) return "expired";
  const until = store.sync((logic) => logic.currentTime()) + SIGNED_IN_ELEVATION_MS;
  store.sync((logic, owner) => logic.elevateChannelSession(owner, store.workspaceId, row.channelSessionId, "signed_in", until));
  store.sync((logic, owner) => logic.audit(owner, store.workspaceId, row.principalId, null, "allow", "step_up_completed"));
  return "completed";
}

export function peekStepUpAccount(store: IdentityAccess, token: string): string | undefined {
  return store.sync((logic, owner) => logic.peekStepUp(owner, store.workspaceId, token))?.accountId;
}

const CALLBACK_PATH = /^\/api\/public\/chat\/([a-z0-9]{16,32})\/oidc\/callback$/;

/**
 * Where a step-up link signs the person in: the agent's active OIDC connection and the web chat slug its callback is
 * registered on. Without one a link could never be completed, so none is issued.
 */
export function stepUpSignIn(store: IdentityAccess, agentId: string): { connectionId: string; slug: string } | undefined {
  for (const connection of store.sync((logic, owner) => logic.listConnections(owner, store.workspaceId))) {
    if (connection.kind !== "oidc" || connection.status !== "active" || connection.agentId !== agentId || !connection.callbackPath) continue;
    const slug = CALLBACK_PATH.exec(connection.callbackPath)?.[1];
    if (slug) return { connectionId: connection.id, slug };
  }
  return undefined;
}

export class ConsumerStepUpRequired extends ConsumerAccessError {
  constructor(readonly reply: string) {
    super("identity.step_up_required");
  }
}