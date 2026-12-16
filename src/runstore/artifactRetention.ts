import { stat } from "node:fs/promises";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ArtifactStorePort, IndexedFileRow } from "../artifacts/storePort.js";
import type { ArtifactExpiredReason } from "../artifacts/record.js";
import { PATH_DENIED_MESSAGE, resolveContainedRelativePath } from "../runread/readArtifact.js";
import { artifactSearchBodyKind, extractSearchBody, readBoundedSearchFile } from "../artifacts/search.js";
import { retentionWindowsFromEnv } from "./retention.js";
import { attemptArtifactsDir } from "./workspaceLayout.js";

/** Available indexed rows of terminal runs inspected per retention sweep. */
export const INDEXED_ARTIFACT_REPAIR_BATCH = 100;

export function logArtifactIndexFailure(scope: string, error: unknown): void {
  console.error(
    `${scope}: artifact index update failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
}

const PATH_MESSAGES = {
  relativeRequired: "path must be relative to the run workspace",
  escapes: "path escapes the run workspace",
  notFound: (relativePath: string) => `Artifact not found: ${relativePath}`,
  denied: PATH_DENIED_MESSAGE,
};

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

export function expireIndexedRun(
  store: ArtifactStorePort,
  owner: OwnerScope,
  runId: string,
  reason: ArtifactExpiredReason,
  now: string,
): Promise<void> {
  return store.expireIndexedRun(owner, runId, reason, now);
}

async function containedFile(
  workspaceDir: string,
  row: IndexedFileRow,
): Promise<{ realPath: string; size: number } | undefined> {
  if (
    row.source_stage_id == null ||
    row.source_attempt == null ||
    row.relative_path == null ||
    row.relative_path.trim() === ""
  ) {
    return undefined;
  }
  const artifactsDir = attemptArtifactsDir(workspaceDir, row.source_stage_id, row.source_attempt);
  try {
    const realPath = await resolveContainedRelativePath(
      artifactsDir,
      row.relative_path,
      PATH_MESSAGES,
    );
    const info = await stat(realPath);
    if (!info.isFile()) return undefined;
    return { realPath, size: info.size };
  } catch {
    return undefined;
  }
}

export async function expireSlimmedIndexed(
  store: ArtifactStorePort,
  owner: OwnerScope,
  workspaceDir: string,
  runId: string,
  maxBytes: number,
  now: string,
): Promise<string[]> {
  const rows = await store.listAvailableIndexed(owner, runId);
  const dropped: string[] = [];
  for (const row of rows) {
    const file = await containedFile(workspaceDir, row);
    if (file !== undefined && file.size > maxBytes) dropped.push(row.key);
  }
  await store.expireIndexedKeys(owner, dropped, "run_slimmed", now);
  return dropped;
}

/** After a failed slim, put back rows from this attempt whose files are still on disk. */
export async function restorePresentSlimmedIndexed(
  store: ArtifactStorePort,
  owner: OwnerScope,
  workspaceDir: string,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  const present: Array<IndexedFileRow & { kind: string }> = [];
  for (const row of await store.listSlimmedIndexed(owner, keys)) {
    const file = await containedFile(workspaceDir, row);
    if (file !== undefined) present.push(row);
  }
  const bodies = new Map<string, string>();
  for (const row of present) {
    if (!artifactSearchBodyKind(row.kind) || row.relative_path == null) continue;
    try {
      const absolute = await resolveContainedRelativePath(
        attemptArtifactsDir(workspaceDir, row.source_stage_id ?? "", row.source_attempt ?? 0),
        row.relative_path,
        PATH_MESSAGES,
      );
      bodies.set(row.key, extractSearchBody(row.kind, await readBoundedSearchFile(absolute)));
    } catch (error) {
      logArtifactIndexFailure(`artifact search body ${row.key}`, error);
    }
  }
  await store.restoreSlimmedIndexed(owner, present.map((row) => row.key), bodies);
}

/** Run statuses whose indexed artifacts the repair checks. Rows of runs in any other status wait. */
const REPAIRABLE_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

/** What the sweep needs besides the artifact store. */
export type IndexedRepairHooks = {
  recoverRefreshing(): Promise<unknown>;
  repairSearch(): Promise<unknown>;
  /** The run's status from the run store (`RunStore.readRunIdentity`), or undefined when the run is gone. */
  runStatus(runId: string): Promise<string | undefined>;
};

/**
 * Inspect up to `limit` available indexed rows, resuming after `afterKey`.
 * Returns the key to resume after. An empty string starts from the first key.
 * A short page wraps the next call to the start. Limit <= 0 leaves the cursor alone.
 */
export async function repairMissingIndexed(
  store: ArtifactStorePort,
  owner: OwnerScope,
  workspaceDirForRun: (runId: string) => string,
  now: string,
  hooks: IndexedRepairHooks,
  limit: number = INDEXED_ARTIFACT_REPAIR_BATCH,
  afterKey = "",
): Promise<string> {
  try {
    await hooks.recoverRefreshing();
  } catch (error) {
    logArtifactIndexFailure("artifact refresh recovery", error);
  }
  if (limit <= 0) return afterKey;
  let rows = await store.listIndexedRepairBatch(owner, afterKey, limit);
  if (rows.length === 0 && afterKey !== "") {
    rows = await store.listIndexedRepairBatch(owner, "", limit);
  }
  const missing: string[] = [];
  const runGone: string[] = [];
  const statuses = new Map<string, string | undefined>();
  for (const row of rows) {
    if (!statuses.has(row.source_run_id)) {
      statuses.set(row.source_run_id, row.source_run_id === "" ? undefined : await hooks.runStatus(row.source_run_id));
    }
    const status = statuses.get(row.source_run_id);
    if (status === undefined) {
      runGone.push(row.key);
      continue;
    }
    if (!REPAIRABLE_RUN_STATUSES.has(status)) continue;
    let workspaceDir: string;
    try {
      workspaceDir = workspaceDirForRun(row.source_run_id);
    } catch (error) {
      console.error(
        `artifact retention: repair skipped ${row.source_run_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const file = await containedFile(workspaceDir, row);
    if (file === undefined) missing.push(row.key);
  }
  await store.expireIndexedKeys(owner, missing, "file_missing", now);
  await store.expireIndexedKeys(owner, runGone, "run_deleted", now);
  try {
    await hooks.repairSearch();
  } catch (error) {
    logArtifactIndexFailure("artifact search repair", error);
  }
  if (rows.length === 0 || rows.length < limit) return "";
  return rows[rows.length - 1]!.key;
}
