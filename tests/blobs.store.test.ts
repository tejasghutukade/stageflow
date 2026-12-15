import { mkdtemp, readFile, readdir, rm, symlink, mkdir, writeFile, lstat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseBlobKey } from "../src/blobs/blobKey.js";
import {
  artifactBlobKey,
  artifactKeyHash,
  putStoredVersion,
  readStoredArtifactFile,
  removeStoredArtifact,
  removeStoredVersion,
} from "../src/artifacts/store.js";
import { LocalBlobStore } from "../src/blobs/localBlobStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { defineBlobStoreConformance } from "../src/conformance/blobStoreConformance.js";

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "blobs-"));
  roots.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
});

defineBlobStoreConformance("memory", () => new MemoryBlobStore());
defineBlobStoreConformance("local", () => {
  const root = path.join(tmpdirSync(), "artifacts");
  return new LocalBlobStore({ namespaces: { artifacts: () => root } });
});

function tmpdirSync(): string {
  // mkdtemp is async; a unique path is enough because the store creates directories on demand
  const dir = path.join(tmpdir(), `blobs-sync-${process.pid}-${Math.random().toString(16).slice(2)}`);
  roots.push(dir);
  return dir;
}

describe("LocalBlobStore layout", () => {
  it("keeps the local owner's files at the namespace root and other owners under owners/", async () => {
    const root = path.join(await freshRoot(), "artifacts");
    const store = new LocalBlobStore({ namespaces: { artifacts: () => root } });
    await store.put(LOCAL_OWNER, parseBlobKey("artifacts/abc/v1/content.md"), Buffer.from("local"));
    await store.put(ownerScope("other"), parseBlobKey("artifacts/abc/v1/content.md"), Buffer.from("other"));
    expect(await readFile(path.join(root, "abc", "v1", "content.md"), "utf8")).toBe("local");
    expect(await readFile(path.join(root, "owners", "other", "abc", "v1", "content.md"), "utf8")).toBe("other");
    expect((await store.list(LOCAL_OWNER, parseBlobKey("artifacts"))).keys).toEqual(["artifacts/abc/v1/content.md"]);
    await expect(
      store.get(LOCAL_OWNER, parseBlobKey("artifacts/owners/other/abc/v1/content.md")),
    ).rejects.toMatchObject({ code: "BLOB_KEY_INVALID" });
  });

  it("rejects an unknown namespace, leaves no temp files and prunes empty folders", async () => {
    const root = path.join(await freshRoot(), "artifacts");
    const store = new LocalBlobStore({ namespaces: { artifacts: () => root } });
    await expect(store.put(LOCAL_OWNER, parseBlobKey("nowhere/a"), Buffer.from("x"))).rejects.toMatchObject({
      code: "BLOB_KEY_INVALID",
    });
    await store.put(LOCAL_OWNER, parseBlobKey("artifacts/k/v1/a.txt"), Buffer.from("x"));
    expect(await readdir(path.join(root, "k", "v1"))).toEqual(["a.txt"]);
    await store.delete(LOCAL_OWNER, parseBlobKey("artifacts/k/v1/a.txt"));
    expect(existsSync(path.join(root, "k"))).toBe(false);
  });

  it("removes a symlink in a prefix without following it", async () => {
    const home = await freshRoot();
    const root = path.join(home, "artifacts");
    const store = new LocalBlobStore({ namespaces: { artifacts: () => root } });
    const outside = path.join(home, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep"), "safe");
    await mkdir(path.join(root, "k"), { recursive: true });
    await symlink(outside, path.join(root, "k", "v2"));
    expect(await store.deletePrefix(LOCAL_OWNER, parseBlobKey("artifacts/k/v2"))).toBe(1);
    expect(await readFile(path.join(outside, "keep"), "utf8")).toBe("safe");
    await expect(lstat(path.join(root, "k", "v2"))).rejects.toThrow();
  });

  it("refuses to read or write through a symlink that leaves the store", async () => {
    const home = await freshRoot();
    const root = path.join(home, "artifacts");
    const store = new LocalBlobStore({ namespaces: { artifacts: () => root } });
    const outside = path.join(home, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "secret"), "secret");
    await mkdir(path.join(root, "k"), { recursive: true });
    await symlink(outside, path.join(root, "k", "link"));
    await expect(store.get(LOCAL_OWNER, parseBlobKey("artifacts/k/link/secret"))).rejects.toMatchObject({
      code: "BLOB_IO",
    });
    await expect(store.put(LOCAL_OWNER, parseBlobKey("artifacts/k/link/new"), Buffer.from("x"))).rejects.toMatchObject({
      code: "BLOB_IO",
    });
    expect(existsSync(path.join(outside, "new"))).toBe(false);
  });
});

describe("artifact content through a blob store", () => {
  it("writes under artifacts/<hash>/v<n>/<file>, reads it back and removes it", async () => {
    const blobs = new MemoryBlobStore();
    const storageKey = "project\u0000stage:sales:summarize\u0000weekly";
    await putStoredVersion(LOCAL_OWNER, { storageKey, version: 1, fileName: "content.md", bytes: Buffer.from("one"), manifest: { version: 1 } },
      blobs,
    );
    const prefix = parseBlobKey(`artifacts/${artifactKeyHash(storageKey)}`);
    expect((await blobs.list(LOCAL_OWNER, prefix)).keys).toEqual([
      `${prefix}/v1/content.md`,
      `${prefix}/v1/manifest.json`,
    ]);
    expect((await readStoredArtifactFile(LOCAL_OWNER, storageKey, 1, "content.md", blobs)).toString("utf8")).toBe("one");
    await expect(readStoredArtifactFile(LOCAL_OWNER, storageKey, 2, "content.md", blobs)).rejects.toThrow(/Artifact not found/);
    await putStoredVersion(LOCAL_OWNER, { storageKey, version: 2, fileName: "content.md", bytes: Buffer.from("two"), manifest: { version: 2 } },
      blobs,
    );
    await removeStoredVersion(LOCAL_OWNER, storageKey, 1, blobs);
    expect((await blobs.list(LOCAL_OWNER, prefix)).keys).toHaveLength(2);
    await removeStoredArtifact(LOCAL_OWNER, storageKey, blobs);
    expect((await blobs.list(LOCAL_OWNER, prefix)).keys).toEqual([]);
  });

  it("replaces blobs left under a version number that has no row", async () => {
    const blobs = new MemoryBlobStore();
    const storageKey = "orphaned";
    await blobs.put(LOCAL_OWNER, artifactBlobKey(storageKey, 1, "stale.bin"), Buffer.from("stale"));
    await putStoredVersion(LOCAL_OWNER, { storageKey, version: 1, fileName: "content.md", bytes: Buffer.from("fresh"), manifest: {} },
      blobs,
    );
    expect(await blobs.head(LOCAL_OWNER, artifactBlobKey(storageKey, 1, "stale.bin"))).toBeUndefined();
    expect((await readStoredArtifactFile(LOCAL_OWNER, storageKey, 1, "content.md", blobs)).toString("utf8")).toBe("fresh");
  });
});
