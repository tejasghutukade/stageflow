import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { createOwnerOnlyDirectory } from "../project/globalHome.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import {
  BlobStoreError,
  blobKeySegments,
  compareKeys,
  pageKeys,
  parseBlobKey,
  parseObjectKey,
  type BlobKey,
} from "./blobKey.js";
import type { BlobBody, BlobHead, BlobStore } from "./blobStore.js";

/** Folder under a namespace root that holds every non-local owner's blobs. */
const OWNERS_DIRECTORY = "owners";
const TEMP_FILE = /^\..+\.[0-9a-f]{16}\.tmp$/;
const MAX_PUT_ATTEMPTS = 5;

export type LocalBlobStoreOptions = {
  /** Namespace to its directory. Resolved on every call so a changed home is picked up. */
  namespaces: Record<string, () => string>;
};

function isErrno(error: unknown, ...codes: string[]): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    codes.includes(String((error as { code: unknown }).code))
  );
}

function ioError(key: string, cause: unknown): BlobStoreError {
  return cause instanceof BlobStoreError ? cause : new BlobStoreError("BLOB_IO", key, { cause });
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Keeps each namespace in the directory it uses today, so no data moves. The local owner maps to
 * that directory itself; any other owner gets `owners/<owner id>/` beneath it.
 */
export class LocalBlobStore implements BlobStore {
  constructor(private readonly options: LocalBlobStoreOptions) {}

  private base(owner: OwnerScope, key: BlobKey): { namespaceRoot: string; ownerRoot: string; relative: string[] } {
    const [namespace, ...relative] = blobKeySegments(key);
    const resolve = this.options.namespaces[namespace!];
    if (resolve === undefined) throw new BlobStoreError("BLOB_KEY_INVALID", key);
    const namespaceRoot = path.resolve(resolve());
    const local = sameOwner(owner, LOCAL_OWNER);
    if (local && relative[0] === OWNERS_DIRECTORY) throw new BlobStoreError("BLOB_KEY_INVALID", key);
    const ownerRoot = local ? namespaceRoot : path.join(namespaceRoot, OWNERS_DIRECTORY, owner.id);
    return { namespaceRoot, ownerRoot, relative };
  }

  private target(owner: OwnerScope, key: BlobKey): { ownerRoot: string; absolute: string; namespaceRoot: string } {
    const { namespaceRoot, ownerRoot, relative } = this.base(owner, key);
    const absolute = path.join(ownerRoot, ...relative);
    if (!isInside(absolute, ownerRoot)) throw new BlobStoreError("BLOB_KEY_INVALID", key);
    return { namespaceRoot, ownerRoot, absolute };
  }

  /** The prefix itself is allowed to be a bare namespace. */
  private prefixTarget(owner: OwnerScope, prefix: BlobKey): { ownerRoot: string; absolute: string } {
    const [namespace] = blobKeySegments(prefix);
    if (this.options.namespaces[namespace!] === undefined) throw new BlobStoreError("BLOB_KEY_INVALID", prefix);
    return this.target(owner, prefix);
  }

  async put(
    owner: OwnerScope,
    key: BlobKey,
    body: BlobBody,
    _options?: { contentType?: string },
  ): Promise<{ size: number; sha256: string }> {
    parseObjectKey(key);
    const { ownerRoot, absolute } = this.target(owner, key);
    const directory = path.dirname(absolute);
    const name = path.basename(absolute);
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.writeOnce(ownerRoot, directory, name, absolute, body);
        } catch (error) {
          // A concurrent delete may prune the empty folder between creating it and opening the file.
          if (isErrno(error, "ENOENT") && attempt < MAX_PUT_ATTEMPTS && body instanceof Uint8Array) continue;
          throw error;
        }
      }
    } catch (error) {
      throw ioError(key, error);
    }
  }

  private async writeOnce(
    ownerRoot: string,
    directory: string,
    name: string,
    absolute: string,
    body: BlobBody,
  ): Promise<{ size: number; sha256: string }> {
    this.ensureDirectories(ownerRoot, directory);
    const rootReal = await realpath(ownerRoot);
    if (!isInside(await realpath(directory), rootReal)) throw new Error("path escapes the blob store");
    const tmp = path.join(directory, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
    const handle = await open(tmp, "wx", 0o600);
    const hash = createHash("sha256");
    let size = 0;
    try {
      const write = async (chunk: Uint8Array): Promise<void> => {
        hash.update(chunk);
        size += chunk.byteLength;
        await handle.write(chunk);
      };
      if (body instanceof Uint8Array) await write(body);
      else for await (const chunk of body) await write(chunk);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(tmp, absolute);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    return { size, sha256: hash.digest("hex") };
  }

  private ensureDirectories(ownerRoot: string, directory: string): void {
    const relative = path.relative(ownerRoot, directory);
    createOwnerOnlyDirectory(ownerRoot);
    let current = ownerRoot;
    for (const segment of relative.split(path.sep).filter((part) => part.length > 0)) {
      current = path.join(current, segment);
      createOwnerOnlyDirectory(current);
    }
  }

  /** The real path of a regular file inside the owner's root, or undefined when there is none. */
  private async regularFile(ownerRoot: string, absolute: string): Promise<string | undefined> {
    let real: string;
    try {
      real = await realpath(absolute);
    } catch (error) {
      if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
      throw error;
    }
    let rootReal: string;
    try {
      rootReal = await realpath(ownerRoot);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return undefined;
      throw error;
    }
    if (!isInside(real, rootReal)) throw new Error("path escapes the blob store");
    const target = await lstat(real);
    return target.isFile() ? real : undefined;
  }

  async get(owner: OwnerScope, key: BlobKey): Promise<AsyncIterable<Uint8Array> | undefined> {
    parseObjectKey(key);
    const { ownerRoot, absolute } = this.target(owner, key);
    try {
      const real = await this.regularFile(ownerRoot, absolute);
      if (real === undefined) return undefined;
      const handle = await open(real, "r");
      return handle.createReadStream();
    } catch (error) {
      if (isErrno(error, "ENOENT")) return undefined;
      throw ioError(key, error);
    }
  }

  async head(owner: OwnerScope, key: BlobKey): Promise<BlobHead | undefined> {
    parseObjectKey(key);
    const { ownerRoot, absolute } = this.target(owner, key);
    try {
      const real = await this.regularFile(ownerRoot, absolute);
      if (real === undefined) return undefined;
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(real)) {
        hash.update(chunk);
        size += (chunk as Buffer).length;
      }
      return { size, sha256: hash.digest("hex") };
    } catch (error) {
      if (isErrno(error, "ENOENT")) return undefined;
      throw ioError(key, error);
    }
  }

  async list(
    owner: OwnerScope,
    prefix: BlobKey,
    options?: { cursor?: string; limit?: number },
  ): Promise<{ keys: BlobKey[]; cursor?: string }> {
    parseBlobKey(prefix);
    const { ownerRoot, absolute } = this.prefixTarget(owner, prefix);
    try {
      const files = await this.walk(owner, ownerRoot, absolute);
      const namespace = blobKeySegments(prefix)[0]!;
      const out = files
        .map((file) => `${namespace}/${path.relative(ownerRoot, file).split(path.sep).join("/")}`)
        .sort(compareKeys) as BlobKey[];
      return pageKeys(out, options);
    } catch (error) {
      throw ioError(prefix, error);
    }
  }

  /** Regular files at or under `start`. Symlinks are not followed. */
  private async walk(owner: OwnerScope, ownerRoot: string, start: string): Promise<string[]> {
    const skipOwners = sameOwner(owner, LOCAL_OWNER);
    const files: string[] = [];
    const visit = async (current: string): Promise<void> => {
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (isErrno(error, "ENOENT", "ENOTDIR")) return;
        throw error;
      }
      if (info.isFile()) {
        if (!TEMP_FILE.test(path.basename(current))) files.push(current);
        return;
      }
      if (!info.isDirectory()) return;
      for (const name of await readdir(current)) {
        if (skipOwners && current === ownerRoot && name === OWNERS_DIRECTORY) continue;
        await visit(path.join(current, name));
      }
    };
    await visit(start);
    return files;
  }

  async delete(owner: OwnerScope, key: BlobKey): Promise<void> {
    parseObjectKey(key);
    const { ownerRoot, absolute } = this.target(owner, key);
    try {
      const info = await lstat(absolute).catch((error) => {
        if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
        throw error;
      });
      if (info === undefined || info.isDirectory()) return;
      await unlink(absolute);
      await this.pruneEmptyParents(ownerRoot, path.dirname(absolute));
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw ioError(key, error);
    }
  }

  async deletePrefix(owner: OwnerScope, prefix: BlobKey): Promise<number> {
    parseBlobKey(prefix);
    const { ownerRoot, absolute } = this.prefixTarget(owner, prefix);
    const skipOwners = sameOwner(owner, LOCAL_OWNER);
    let removed = 0;
    const remove = async (current: string): Promise<boolean> => {
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (isErrno(error, "ENOENT", "ENOTDIR")) return true;
        throw error;
      }
      if (info.isDirectory()) {
        let empty = true;
        for (const name of await readdir(current)) {
          if (skipOwners && current === ownerRoot && name === OWNERS_DIRECTORY) {
            empty = false;
            continue;
          }
          if (!(await remove(path.join(current, name)))) empty = false;
        }
        if (empty && current !== ownerRoot) await rmdir(current).catch((e) => {
          if (!isErrno(e, "ENOENT")) throw e;
        });
        return empty;
      }
      await unlink(current).catch((error) => {
        if (!isErrno(error, "ENOENT")) throw error;
      });
      removed += 1;
      return true;
    };
    try {
      await remove(absolute);
      await this.pruneEmptyParents(ownerRoot, path.dirname(absolute));
    } catch (error) {
      throw ioError(prefix, error);
    }
    return removed;
  }

  private async pruneEmptyParents(ownerRoot: string, from: string): Promise<void> {
    let current = from;
    while (current !== ownerRoot && isInside(current, ownerRoot)) {
      try {
        await rmdir(current);
      } catch {
        return;
      }
      current = path.dirname(current);
    }
  }
}
