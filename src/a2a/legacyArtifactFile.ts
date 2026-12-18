import { readFile, unlink } from "node:fs/promises";

/**
 * Artifact content frozen before A2A wrote to the blob store is a loose file whose path the row
 * keeps. It is read and removed in place; nothing moves it. A later release can sweep these.
 */
export function readLegacyArtifactFile(contentPath: string): Promise<Buffer> {
  return readFile(contentPath);
}

/** A file already gone is not an error. */
export async function removeLegacyArtifactFile(contentPath: string): Promise<void> {
  await unlink(contentPath).catch(() => undefined);
}
