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

export async function issueStepUp(
  store: IdentityAccess,
  input: { channelSessionId: string; agentId: string; accountId: string; principalId: string; slug: string },
  origin: string,
): Promise<{ token: string; url: string; reply: string }> {
  const { port, owner, workspaceId } = store;
  const token = randomBytes(32).toString("base64url");
  const expiresAt = await port.currentTime(owner, workspaceId) + STEP_UP_LINK_MS;
  await port.insertStepUp(owner, workspaceId, {
    token,
    channelSessionId: input.channelSessionId,
    agentId: input.agentId,
    accountId: input.accountId,
    principalId: input.principalId,
    expiresAt,
  });
  await port.audit(owner, workspaceId, input.principalId, null, "allow", "step_up_issued");
  const path = buildStepUpPath(input.slug, token);
  const absolute = `${origin}${path}`;
  return { token, url: absolute, reply: stepUpReply(absolute) };
}

export type StepUpOutcome = "completed" | "account_mismatch" | "expired";

export async function tryCompleteStepUp(store: IdentityAccess, token: string, signedInAccountId: string): Promise<StepUpOutcome> {
  const { port, owner, workspaceId } = store;
  const peeked = await port.peekStepUp(owner, workspaceId, token);
  if (!peeked) {
    await port.consumeStepUp(owner, workspaceId, token);
    return "expired";
  }
  if (peeked.accountId !== signedInAccountId) {
    await port.audit(owner, workspaceId, peeked.principalId, null, "deny", "step_up_denied_account_mismatch");
    return "account_mismatch";
  }
  const row = await port.consumeStepUp(owner, workspaceId, token);
  if (!row) return "expired";
  const until = await port.currentTime(owner, workspaceId) + SIGNED_IN_ELEVATION_MS;
  await port.elevateChannelSession(owner, workspaceId, row.channelSessionId, "signed_in", until);
  await port.audit(owner, workspaceId, row.principalId, null, "allow", "step_up_completed");
  return "completed";
}

export async function peekStepUpAccount(store: IdentityAccess, token: string): Promise<string | undefined> {
  return (await store.port.peekStepUp(store.owner, store.workspaceId, token))?.accountId;
}

const CALLBACK_PATH = /^\/api\/public\/chat\/([a-z0-9]{16,32})\/oidc\/callback$/;

/**
 * Where a step-up link signs the person in: the agent's active OIDC connection and the web chat slug its callback is
 * registered on. Without one a link could never be completed, so none is issued.
 */
export async function stepUpSignIn(store: IdentityAccess, agentId: string): Promise<{ connectionId: string; slug: string } | undefined> {
  for (const connection of await store.port.listConnections(store.owner, store.workspaceId)) {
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