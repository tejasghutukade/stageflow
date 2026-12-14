import { createHash } from "node:crypto";
import { lstatSync, readdirSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import path from "node:path";
import { BlobStoreError, parseBlobKey, type BlobKey } from "../blobs/blobKey.js";
import { readBlobBytes, type BlobStore } from "../blobs/blobStore.js";
import { LocalBlobStore } from "../blobs/localBlobStore.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import { createOwnerOnlyDirectory, globalStageflowHome } from "../project/globalHome.js";

let failNextWrite = false;
let failAfterRename = false;

export const STALE_STAGING_DIRECTORY_MS = 10 * 60 * 1000;

/** Marks a failure that stands in for a crash: the blobs it leaves behind are not cleaned up. */
export const RETAIN_BLOBS = Symbol("retainBlobs");

export function setPublishWriteFailureForTests(enabled: boolean): void {
  failNextWrite = enabled;
}

export function setPublishCommitFailureForTests(enabled: boolean): void {
  failAfterRename = enabled;
}

export function artifactStoreRoot(): string {
  return path.join(globalStageflowHome(), "artifacts");
}

export function artifactKeyHash(storageKey: string): string {
  return createHash("sha256").update(storageKey).digest("hex").slice(0, 32);
}

let installedBlobs: BlobStore | undefined;
/** Hosts holding the current choice: `installedBlobs`, or the local directory when that is undefined. */
let blobHolders = 0;

export const ARTIFACT_BLOBS_CONFLICT =
  "another Host in this process keeps artifact content in a different blob store; close it first";

/**
 * Claims where this process keeps artifact content for one Host: `blobs`, or today's directory when undefined.
 * Hosts in one process must agree: a claim that differs from a held one throws `ARTIFACT_BLOBS_CONFLICT`.
 * Returns the release, which is safe to call more than once; the choice is dropped when the last holder releases.
 */
export function claimArtifactBlobStore(blobs: BlobStore | undefined): () => void {
  if (blobHolders > 0 && installedBlobs !== blobs) throw new Error(ARTIFACT_BLOBS_CONFLICT);
  installedBlobs = blobs;
  blobHolders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    blobHolders -= 1;
    if (blobHolders === 0) installedBlobs = undefined;
  };
}

/** Whether artifact content lives in an injected blob store rather than today's directory. */
export function artifactBlobsInjected(): boolean {
  return installedBlobs !== undefined;
}

/** The blob store that holds artifact content: the installed one, else the `artifacts` namespace in today's directory. */
export function artifactBlobStore(): BlobStore {
  return installedBlobs ?? new LocalBlobStore({ namespaces: { artifacts: artifactStoreRoot } });
}

/** Host wiring: artifact rows and content belong to the local owner. */
export const HOST_ARTIFACT_OWNER: OwnerScope = LOCAL_OWNER;
const ARTIFACT_CONTENT_OWNER: OwnerScope = HOST_ARTIFACT_OWNER;

export function artifactBlobKey(storageKey: string, version?: number, fileName?: string): BlobKey {
  const segments = ["artifacts", artifactKeyHash(storageKey)];
  if (version !== undefined) segments.push(`v${version}`);
  if (fileName !== undefined) segments.push(fileName);
  return parseBlobKey(segments.join("/"));
}

export async function readStoredArtifactFile(
  storageKey: string,
  version: number,
  fileName: string,
  blobs: BlobStore = artifactBlobStore(),
): Promise<Buffer> {
  const relative = path.posix.join(artifactKeyHash(storageKey), `v${version}`, fileName);
  let stream: AsyncIterable<Uint8Array> | undefined;
  try {
    stream = await blobs.get(ARTIFACT_CONTENT_OWNER, artifactBlobKey(storageKey, version, fileName));
  } catch (error) {
    if (error instanceof BlobStoreError && error.code === "BLOB_KEY_INVALID") {
      throw new Error("path escapes the artifact store");
    }
    throw error;
  }
  if (stream === undefined) throw new Error(`Artifact not found: ${relative}`);
  return readBlobBytes(stream);
}

/**
 * Puts a version's content and manifest under their final keys. The version is visible only once
 * its database row commits; blobs without a row are removed by the next publish or sweep.
 */
export async function putStoredVersion(
  input: {
    storageKey: string;
    version: number;
    fileName: string;
    bytes: Buffer;
    manifest: unknown;
  },
  blobs: BlobStore = artifactBlobStore(),
): Promise<void> {
  // A leftover from an earlier crash: no row owns it, so replace it.
  await blobs.deletePrefix(ARTIFACT_CONTENT_OWNER, artifactBlobKey(input.storageKey, input.version));
  if (failNextWrite) {
    failNextWrite = false;
    throw new Error("injected publish failure");
  }
  await blobs.put(
    ARTIFACT_CONTENT_OWNER,
    artifactBlobKey(input.storageKey, input.version, input.fileName),
    input.bytes,
  );
  await blobs.put(
    ARTIFACT_CONTENT_OWNER,
    artifactBlobKey(input.storageKey, input.version, "manifest.json"),
    Buffer.from(JSON.stringify(input.manifest), "utf8"),
    { contentType: "application/json" },
  );
  if (failAfterRename) {
    failAfterRename = false;
    throw Object.assign(new Error("injected publish commit failure"), { [RETAIN_BLOBS]: true });
  }
}

export async function writeStoredVersion(input: {
  storageKey: string;
  version: number;
  fileName: string;
  bytes: Buffer;
  manifest: unknown;
}): Promise<void> {
  const blobs = artifactBlobStore();
  try {
    await putStoredVersion(input, blobs);
  } catch (error) {
    await removeStoredVersion(input.storageKey, input.version, blobs);
    throw error;
  }
}

export async function removeStoredVersion(
  storageKey: string,
  version: number,
  blobs: BlobStore = artifactBlobStore(),
): Promise<void> {
  await blobs.deletePrefix(ARTIFACT_CONTENT_OWNER, artifactBlobKey(storageKey, version));
}

export async function removeStoredArtifact(
  storageKey: string,
  blobs: BlobStore = artifactBlobStore(),
): Promise<void> {
  await blobs.deletePrefix(ARTIFACT_CONTENT_OWNER, artifactBlobKey(storageKey));
}

function keyDirectory(storageKey: string): { keyDir: string } {
  const root = artifactStoreRoot();
  createOwnerOnlyDirectory(root);
  return { keyDir: containedStorePath(root, artifactKeyHash(storageKey)) };
}

function containedStorePath(root: string, ...segments: string[]): string {
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      throw new Error("path escapes the artifact store");
    }
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...segments);
  const relative = path.relative(resolvedRoot, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("path escapes the artifact store");
  }
  return target;
}

/**
 * Removes `.staging-*` folders that earlier versions left behind. Publishing no longer stages;
 * this is file-level cleanup of that older layout.
 */
export function sweepStaleStagingDirectoriesSync(storageKey: string, now = Date.now()): void {
  if (artifactBlobsInjected()) return;
  const { keyDir } = keyDirectory(storageKey);
  const rootStat = lstatIfExists(keyDir);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  let names: string[];
  try {
    names = readdirSync(keyDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(".staging-")) continue;
    let child: string;
    try {
      child = containedStorePath(keyDir, name);
    } catch {
      continue;
    }
    const childStat = lstatIfExists(child);
    if (!childStat) continue;
    if (now - childStat.mtimeMs <= STALE_STAGING_DIRECTORY_MS) continue;
    try {
      removeContainedEntrySync(keyDir, child);
    } catch {
      // best effort: a leftover staging directory must not fail the publish
    }
  }
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && (error as { code: unknown }).code === "ENOENT";
}

function lstatIfExists(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

function assertInsideKeyDir(keyDir: string, target: string): void {
  const relative = path.relative(keyDir, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("path escapes the artifact store");
  }
}

function removeContainedEntrySync(keyDir: string, target: string): void {
  assertInsideKeyDir(keyDir, target);
  const stat = lstatIfExists(target);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    unlinkSync(target);
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) {
      if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
        throw new Error("path escapes the artifact store");
      }
      removeContainedEntrySync(keyDir, containedStorePath(target, name));
    }
    rmdirSync(target);
    return;
  }
  unlinkSync(target);
}
