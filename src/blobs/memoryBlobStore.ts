import { createHash } from "node:crypto";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  compareKeys,
  keyUnderPrefix,
  pageKeys,
  parseBlobKey,
  parseObjectKey,
  type BlobKey,
} from "./blobKey.js";
import type { BlobBody, BlobHead, BlobStore } from "./blobStore.js";

type Entry = { bytes: Buffer; sha256: string; contentType?: string };

async function collect(body: BlobBody): Promise<Buffer> {
  if (body instanceof Uint8Array) return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** In-memory `BlobStore` for tests. */
export class MemoryBlobStore implements BlobStore {
  private readonly owners = new Map<string, Map<string, Entry>>();

  private entries(owner: OwnerScope): Map<string, Entry> {
    let map = this.owners.get(owner.id);
    if (map === undefined) {
      map = new Map();
      this.owners.set(owner.id, map);
    }
    return map;
  }

  async put(
    owner: OwnerScope,
    key: BlobKey,
    body: BlobBody,
    options?: { contentType?: string },
  ): Promise<{ size: number; sha256: string }> {
    parseObjectKey(key);
    const bytes = await collect(body);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.entries(owner).set(key, {
      bytes,
      sha256,
      ...(options?.contentType !== undefined ? { contentType: options.contentType } : {}),
    });
    return { size: bytes.length, sha256 };
  }

  async get(owner: OwnerScope, key: BlobKey): Promise<AsyncIterable<Uint8Array> | undefined> {
    parseObjectKey(key);
    const entry = this.entries(owner).get(key);
    if (entry === undefined) return undefined;
    const bytes = entry.bytes;
    return (async function* () {
      const step = 64 * 1024;
      for (let offset = 0; offset < bytes.length; offset += step) {
        yield bytes.subarray(offset, Math.min(offset + step, bytes.length));
      }
    })();
  }

  async head(owner: OwnerScope, key: BlobKey): Promise<BlobHead | undefined> {
    parseObjectKey(key);
    const entry = this.entries(owner).get(key);
    if (entry === undefined) return undefined;
    return {
      size: entry.bytes.length,
      sha256: entry.sha256,
      ...(entry.contentType !== undefined ? { contentType: entry.contentType } : {}),
    };
  }

  async list(
    owner: OwnerScope,
    prefix: BlobKey,
    options?: { cursor?: string; limit?: number },
  ): Promise<{ keys: BlobKey[]; cursor?: string }> {
    parseBlobKey(prefix);
    const keys = [...this.entries(owner).keys()]
      .filter((key) => keyUnderPrefix(key, prefix))
      .sort(compareKeys) as BlobKey[];
    return pageKeys(keys, options);
  }

  async delete(owner: OwnerScope, key: BlobKey): Promise<void> {
    parseObjectKey(key);
    this.entries(owner).delete(key);
  }

  async deletePrefix(owner: OwnerScope, prefix: BlobKey): Promise<number> {
    parseBlobKey(prefix);
    const map = this.entries(owner);
    let removed = 0;
    for (const key of [...map.keys()]) {
      if (keyUnderPrefix(key, prefix)) {
        map.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
