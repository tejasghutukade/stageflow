import { randomBytes } from "node:crypto";
import type { OwnerScope } from "../owner/ownerScope.js";
import { SlidingWindowLimiter } from "../util/slidingWindowLimiter.js";
import { ArtifactPublishError } from "./limits.js";
import { ArtifactQueryError } from "./query.js";
import { removeStoredArtifact } from "./store.js";
import type { ArtifactStorePort } from "./storePort.js";

export const SESSION_ARTIFACT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_ARTIFACTS_PER_SESSION = 32;
export const SESSION_ARTIFACTS_PER_MESSAGE = 4;
export const SESSION_ARTIFACT_RATE_LIMIT = 12;
export const SESSION_ARTIFACT_RATE_WINDOW_MS = 60_000;

export type SessionArtifactScope = {
  assertSessionArtifactCaps(
    store: ArtifactStorePort,
    owner: OwnerScope,
    sessionId: string,
    presentedInMessage: number,
    nowMs: number,
  ): Promise<void>;
};

export function createSessionArtifactScope(): SessionArtifactScope {
  const limiter = new SlidingWindowLimiter(SESSION_ARTIFACT_RATE_WINDOW_MS);
  return {
    async assertSessionArtifactCaps(store, owner, sessionId, presentedInMessage, nowMs) {
      const rate = limiter.take(sessionId, SESSION_ARTIFACT_RATE_LIMIT, nowMs);
      if (!rate.ok) {
        throw new ArtifactPublishError(
          429,
          "ui.rate_limited",
          `Too many session artifacts. Try again in ${rate.retryAfterSec}s`,
          [{ path: "program", message: `Too many session artifacts. Try again in ${rate.retryAfterSec}s` }],
        );
      }
      if (presentedInMessage > SESSION_ARTIFACTS_PER_MESSAGE) {
        throw new ArtifactPublishError(429, "ui.message_cap", "This message already has the maximum number of session artifacts", [
          { path: "program", message: "This message already has the maximum number of session artifacts" },
        ]);
      }
      if ((await store.countSessionArtifacts(owner, sessionId)) >= SESSION_ARTIFACTS_PER_SESSION) {
        throw new ArtifactPublishError(429, "ui.session_cap", "This conversation already has the maximum number of session artifacts", [
          { path: "program", message: "This conversation already has the maximum number of session artifacts" },
        ]);
      }
    },
  };
}

export function sessionArtifactExpiresAt(nowMs: number): string {
  return new Date(nowMs + SESSION_ARTIFACT_TTL_MS).toISOString();
}

export function newSessionArtifactId(): string {
  return `c${randomBytes(8).toString("hex")}`;
}

export async function promoteSessionArtifact(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  now = new Date().toISOString(),
): Promise<void> {
  const outcome = await store.promoteSessionArtifact(owner, storageKey, now);
  if (outcome === "not_found") throw new ArtifactQueryError(404, "artifact.not_found", "Artifact not found");
  if (outcome === "not_session") throw new ArtifactQueryError(409, "artifact.not_session", "That artifact is already kept");
  if (outcome === "expired") {
    throw new ArtifactQueryError(409, "artifact.expired", "An expired session artifact cannot be kept");
  }
}

export function expireDueSessionArtifacts(store: ArtifactStorePort, owner: OwnerScope, now: string): Promise<number> {
  return store.expireDueSessionArtifacts(owner, now);
}

export async function purgeSessionArtifacts(
  store: ArtifactStorePort,
  owner: OwnerScope,
  sessionIds: readonly string[],
): Promise<number> {
  if (sessionIds.length === 0) return 0;
  const keys = await store.listSessionArtifactKeys(owner, sessionIds);
  for (const key of keys) {
    await store.deleteArtifactRows(owner, key);
    try {
      await removeStoredArtifact(owner, key);
    } catch (error) {
      console.error(
        `session artifact purge: failed to remove store directory for ${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return keys.length;
}
