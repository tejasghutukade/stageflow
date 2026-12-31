import type { OwnerScope } from "../owner/ownerScope.js";
import { removeStoredVersion } from "./store.js";
import type { ArtifactStorePort, ArtifactVersionRow } from "./storePort.js";

export type { ArtifactVersionRow };

export type ArtifactVersionInfo = {
  version: number;
  size_bytes: number | null;
  content_hash: string | null;
  created_at: string;
  pinned: boolean;
  current: boolean;
  kind: string | null;
};

let pruneFailure: (() => void) | undefined;

export function setPruneFailureForTests(fn?: () => void): void {
  pruneFailure = fn;
}

export function artifactVersionKind(manifestJson: string | null | undefined): string | null {
  if (!manifestJson) return null;
  try {
    const parsed = JSON.parse(manifestJson) as { kind?: unknown };
    return typeof parsed.kind === "string" && parsed.kind.length > 0 ? parsed.kind : null;
  } catch {
    return null;
  }
}

export async function listArtifactVersions(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  currentVersion: number,
): Promise<ArtifactVersionInfo[]> {
  const rows = await store.listVersions(owner, storageKey);
  return rows.map((row) => ({
    version: row.version,
    size_bytes: row.size_bytes,
    content_hash: row.content_hash,
    created_at: row.created_at,
    pinned: row.pinned,
    current: row.version === currentVersion,
    kind: artifactVersionKind(row.manifest_json),
  }));
}

export function readArtifactVersionRow(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  version: number,
): Promise<ArtifactVersionRow | undefined> {
  return store.getVersion(owner, storageKey, version);
}

export async function pruneArtifactVersions(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  currentVersion: number,
  keep: number,
): Promise<void> {
  if (pruneFailure) {
    const fail = pruneFailure;
    pruneFailure = undefined;
    fail();
  }
  const rows = await store.listVersionsForPrune(owner, storageKey);
  const keepSet = new Set<number>();
  for (const row of rows.slice(0, keep)) keepSet.add(row.version);
  for (const row of rows) {
    if (row.pinned || row.runFile) keepSet.add(row.version);
  }
  keepSet.add(currentVersion);
  for (const row of rows) {
    if (keepSet.has(row.version) || row.version === currentVersion) continue;
    await store.deleteVersionRow(owner, storageKey, row.version);
    if (row.storage === "store") {
      try {
        await removeStoredVersion(owner, storageKey, row.version);
      } catch (error) {
        console.error(
          `artifact publish: failed to remove pruned version ${storageKey} v${row.version}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
