import type { OwnerScope } from "../owner/ownerScope.js";
import type { BlobKey } from "./blobKey.js";

export type BlobBody = Uint8Array | AsyncIterable<Uint8Array>;

export type BlobHead = { size: number; sha256: string; contentType?: string };

/**
 * File content the Host stores and serves, keyed `<namespace>/<path>`.
 *
 * - `put` is atomic per key: a reader sees the old content or the new, never a partial write.
 * - No append and no rename. A file still being written is not a blob yet.
 * - Errors carry a code (`BLOB_KEY_INVALID`, `BLOB_IO`) and the key, never content.
 * - Owner B cannot read, list or delete owner A's keys.
 * - A prefix matches whole path segments: `a/b` covers `a/b` and `a/b/c`, not `a/bc`.
 */
export interface BlobStore {
  put(
    owner: OwnerScope,
    key: BlobKey,
    body: BlobBody,
    options?: { contentType?: string },
  ): Promise<{ size: number; sha256: string }>;
  get(owner: OwnerScope, key: BlobKey): Promise<AsyncIterable<Uint8Array> | undefined>;
  head(owner: OwnerScope, key: BlobKey): Promise<BlobHead | undefined>;
  /** Keys under `prefix` in ascending order. `cursor` is the last key of the previous page. */
  list(
    owner: OwnerScope,
    prefix: BlobKey,
    options?: { cursor?: string; limit?: number },
  ): Promise<{ keys: BlobKey[]; cursor?: string }>;
  /** A missing key is not an error. */
  delete(owner: OwnerScope, key: BlobKey): Promise<void>;
  /** Returns how many blobs were removed. */
  deletePrefix(owner: OwnerScope, prefix: BlobKey): Promise<number>;
}

export async function readBlobBytes(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  return Buffer.concat(chunks);
}
