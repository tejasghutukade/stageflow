import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { parseBlobKey, type BlobKey } from "../../src/blobs/blobKey.js";
import { readBlobBytes, type BlobStore } from "../../src/blobs/blobStore.js";
import { LOCAL_OWNER, ownerScope } from "../../src/owner/ownerScope.js";

const OTHER = ownerScope("other");
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const key = (value: string): BlobKey => parseBlobKey(value);

async function* chunks(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += size) {
    yield bytes.subarray(offset, offset + size);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function read(store: BlobStore, owner: typeof LOCAL_OWNER, k: BlobKey): Promise<Buffer | undefined> {
  const stream = await store.get(owner, k);
  return stream === undefined ? undefined : readBlobBytes(stream);
}

/** Behaviour every `BlobStore` shares. `namespace` is one the store serves. */
export function blobStoreConformance(name: string, make: () => BlobStore, namespace = "artifacts"): void {
  const k = (rest: string): BlobKey => key(`${namespace}/${rest}`);

  describe(`blob store conformance: ${name}`, () => {
    it("round-trips empty, small and multi-MB bodies", async () => {
      const store = make();
      const bodies: Array<[string, Buffer]> = [
        ["empty", Buffer.alloc(0)],
        ["small", Buffer.from("hello blob")],
        ["large", Buffer.alloc(5 * 1024 * 1024, 7)],
      ];
      for (const [label, bytes] of bodies) {
        const result = await store.put(LOCAL_OWNER, k(`rt/${label}.bin`), bytes);
        expect(result).toEqual({ size: bytes.length, sha256: sha(bytes) });
        expect((await read(store, LOCAL_OWNER, k(`rt/${label}.bin`)))?.equals(bytes)).toBe(true);
      }
    });

    it("accepts a streamed body", async () => {
      const store = make();
      const bytes = Buffer.alloc(300_000, 3);
      const result = await store.put(LOCAL_OWNER, k("stream/a.bin"), chunks(bytes, 64 * 1024));
      expect(result).toEqual({ size: bytes.length, sha256: sha(bytes) });
      expect(await read(store, LOCAL_OWNER, k("stream/a.bin"))).toEqual(bytes);
    });

    it("reports size and hash from head, and nothing for a missing key", async () => {
      const store = make();
      const bytes = Buffer.from("headed");
      await store.put(LOCAL_OWNER, k("head/a.txt"), bytes);
      expect(await store.head(LOCAL_OWNER, k("head/a.txt"))).toMatchObject({ size: bytes.length, sha256: sha(bytes) });
      expect(await store.head(LOCAL_OWNER, k("head/missing.txt"))).toBeUndefined();
      expect(await store.get(LOCAL_OWNER, k("head/missing.txt"))).toBeUndefined();
    });

    it("overwrites atomically: a concurrent get sees the old or the new body", async () => {
      const store = make();
      const oldBody = Buffer.alloc(2 * 1024 * 1024, 1);
      const newBody = Buffer.alloc(2 * 1024 * 1024, 2);
      const target = k("atomic/a.bin");
      await store.put(LOCAL_OWNER, target, oldBody);
      let done = false;
      const writer = store.put(LOCAL_OWNER, target, chunks(newBody, 256 * 1024)).finally(() => {
        done = true;
      });
      const seen = new Set<number>();
      while (!done) {
        await new Promise((resolve) => setImmediate(resolve));
        const got = await read(store, LOCAL_OWNER, target);
        expect(got).toBeDefined();
        expect(got!.length).toBe(oldBody.length);
        const first = got![0]!;
        expect(got!.equals(Buffer.alloc(got!.length, first))).toBe(true);
        seen.add(first);
      }
      await writer;
      for (const value of seen) expect([1, 2]).toContain(value);
      expect((await read(store, LOCAL_OWNER, target))?.equals(newBody)).toBe(true);
    });

    it("lists a prefix in stable order and pages with a cursor", async () => {
      const store = make();
      const names = ["a/3", "a/1", "a/2", "a/10", "a-b/1", "ab/1"];
      for (const rest of names) await store.put(LOCAL_OWNER, k(`list/${rest}`), Buffer.from(rest));
      const all = await store.list(LOCAL_OWNER, k("list/a"));
      expect(all.keys).toEqual([k("list/a/1"), k("list/a/10"), k("list/a/2"), k("list/a/3")]);
      expect(all.cursor).toBeUndefined();
      const paged: BlobKey[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.list(LOCAL_OWNER, k("list/a"), { limit: 3, cursor });
        expect(page.keys.length).toBeLessThanOrEqual(3);
        paged.push(...page.keys);
        cursor = page.cursor;
      } while (cursor !== undefined);
      expect(paged).toEqual(all.keys);
      expect((await store.list(LOCAL_OWNER, k("list"))).keys.length).toBe(names.length);
    });

    it("deletes a key and a prefix, and a missing key is not an error", async () => {
      const store = make();
      await store.put(LOCAL_OWNER, k("del/a/1"), Buffer.from("1"));
      await store.put(LOCAL_OWNER, k("del/a/2"), Buffer.from("2"));
      await store.put(LOCAL_OWNER, k("del/ab/1"), Buffer.from("3"));
      await store.delete(LOCAL_OWNER, k("del/a/1"));
      await store.delete(LOCAL_OWNER, k("del/a/1"));
      expect(await store.head(LOCAL_OWNER, k("del/a/1"))).toBeUndefined();
      expect(await store.deletePrefix(LOCAL_OWNER, k("del/a"))).toBe(1);
      expect(await store.deletePrefix(LOCAL_OWNER, k("del/a"))).toBe(0);
      expect((await store.list(LOCAL_OWNER, k("del"))).keys).toEqual([k("del/ab/1")]);
    });

    it("rejects invalid keys with BLOB_KEY_INVALID", async () => {
      const store = make();
      const bad = [
        "",
        "/artifacts/a",
        "artifacts//a",
        "artifacts/../a",
        "artifacts/./a",
        "artifacts/a\\b",
        "artifacts/a\0b",
        `artifacts/${"x".repeat(1100)}`,
        "artifacts/a/",
      ];
      for (const value of bad) {
        expect(() => parseBlobKey(value), JSON.stringify(value.slice(0, 20))).toThrowError(
          expect.objectContaining({ code: "BLOB_KEY_INVALID" }),
        );
      }
      expect(parseBlobKey(`artifacts/${"x".repeat(1000)}`)).toBeTruthy();
      await expect(store.put(LOCAL_OWNER, "artifacts" as BlobKey, Buffer.from("x"))).rejects.toMatchObject({
        code: "BLOB_KEY_INVALID",
      });
      await expect(store.get(LOCAL_OWNER, "artifacts/../x" as BlobKey)).rejects.toMatchObject({
        code: "BLOB_KEY_INVALID",
      });
    });

    it("keeps one owner's blobs from another", async () => {
      const store = make();
      const target = k("iso/a.txt");
      await store.put(LOCAL_OWNER, target, Buffer.from("mine"));
      expect(await store.head(OTHER, target)).toBeUndefined();
      expect(await store.get(OTHER, target)).toBeUndefined();
      expect((await store.list(OTHER, k("iso"))).keys).toEqual([]);
      await store.put(OTHER, target, Buffer.from("theirs"));
      await store.delete(OTHER, target);
      expect(await read(store, LOCAL_OWNER, target)).toEqual(Buffer.from("mine"));
      await store.put(OTHER, k("iso/b.txt"), Buffer.from("b"));
      expect(await store.deletePrefix(LOCAL_OWNER, k("iso"))).toBe(1);
      expect(await read(store, OTHER, k("iso/b.txt"))).toEqual(Buffer.from("b"));
      expect((await store.list(LOCAL_OWNER, k("iso"))).keys).toEqual([]);
    });
  });
}
