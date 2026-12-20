import type { OwnerScope } from "../owner/ownerScope.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import { retentionWindowsFromEnv } from "./retention.js";

/**
 * Purge time for an indexed artifact, from the run retention window.
 * Null until the run has a terminal status and a finished_at.
 */
export function indexedExpiresAt(
  status: string,
  finishedAt: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (finishedAt == null || finishedAt === "") return null;
  const windows = retentionWindowsFromEnv(env);
  const window =
    status === "succeeded"
      ? windows.succeeded
      : status === "failed"
        ? windows.failed
        : status === "cancelled"
          ? windows.cancelled
          : undefined;
  if (window === undefined) return null;
  const ms = Date.parse(finishedAt);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + window.purgeMs).toISOString();
}

/** Set expires_at once. Rows that already have one are left alone. */
export async function stampIndexedExpiresAt(
  store: ArtifactStorePort,
  owner: OwnerScope,
  runId: string,
  status: string,
  finishedAt: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const expires = indexedExpiresAt(status, finishedAt, env);
  if (expires == null) return;
  await store.stampIndexedExpiry(owner, runId, expires);
}
