import { chmod, mkdir, mkdtemp, rm, symlink, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseBlobKey } from "../src/blobs/blobKey.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryWorkspaceSnapshots } from "../src/toolExecutor/memoryWorkspaceSnapshots.js";
import { LocalWorkspaceSnapshots, bindWorkspaceSnapshots } from "../src/toolExecutor/workspaceSnapshots.js";
import { defineWorkspaceSnapshotsConformance } from "../src/conformance/workspaceSnapshotsConformance.js";

defineWorkspaceSnapshotsConformance("local", () => new LocalWorkspaceSnapshots(), {
  copiesContent: false,
  discardInvalidatesRestore: false,
  keepsModes: true,
});

defineWorkspaceSnapshotsConformance(
  "memory",
  (scratch) => new MemoryWorkspaceSnapshots(new MemoryBlobStore(), { restoreParent: scratch }),
  { copiesContent: true, discardInvalidatesRestore: true, keepsModes: true },
);

describe("LocalWorkspaceSnapshots", () => {
  it("snapshots as local:<runId> and restores the same workspace", async () => {
    const snapshots = new LocalWorkspaceSnapshots();
    const workspace = { owner: LOCAL_OWNER, id: "w", root: "/tmp/w" };
    expect(await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace })).toEqual({ snapshotId: "local:run-1" });
    expect((await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId: "local:run-1" })).workspace).toBe(workspace);
  });
});

describe("bindWorkspaceSnapshots", () => {
  it("snapshots the holder's workspace and stores the restored one", async () => {
    const first = { owner: LOCAL_OWNER, id: "w", root: "/tmp/first" };
    const holder = { current: first };
    const local = new LocalWorkspaceSnapshots();
    const bound = bindWorkspaceSnapshots(local, holder);
    const { snapshotId } = await bound.snapshot(LOCAL_OWNER, { runId: "run-1" });
    holder.current = { owner: LOCAL_OWNER, id: "w", root: "/tmp/other" };
    await bound.restore(LOCAL_OWNER, { runId: "run-1", snapshotId });
    expect(holder.current).toBe(first);
  });
});

describe("MemoryWorkspaceSnapshots", () => {
  async function scratch() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sf-mem-snap-"));
    const root = path.join(dir, "ws");
    await mkdir(root);
    return { dir, root, ws: { owner: LOCAL_OWNER, id: "w", root } };
  }

  it("skips symlinks", async () => {
    const { dir, root, ws } = await scratch();
    try {
      await writeFile(path.join(root, "a.txt"), "a");
      await symlink("a.txt", path.join(root, "link"));
      const snaps = new MemoryWorkspaceSnapshots(new MemoryBlobStore(), { restoreParent: dir });
      const { snapshotId } = await snaps.snapshot(LOCAL_OWNER, { runId: "r", workspace: ws });
      const restored = await snaps.restore(LOCAL_OWNER, { runId: "r", snapshotId });
      expect(await readdir(restored.workspace.root)).toEqual(["a.txt"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("restores twice when a folder is read-only", async () => {
    const { dir, root, ws } = await scratch();
    let restoredRoot: string | undefined;
    try {
      await mkdir(path.join(root, "ro"));
      await writeFile(path.join(root, "ro", "f.txt"), "f");
      await chmod(path.join(root, "ro"), 0o555);
      const snaps = new MemoryWorkspaceSnapshots(new MemoryBlobStore(), { restoreParent: dir });
      const { snapshotId } = await snaps.snapshot(LOCAL_OWNER, { runId: "r", workspace: ws });
      await snaps.restore(LOCAL_OWNER, { runId: "r", snapshotId });
      const again = await snaps.restore(LOCAL_OWNER, { runId: "r", snapshotId });
      restoredRoot = again.workspace.root;
      expect(await readdir(path.join(again.workspace.root, "ro"))).toEqual(["f.txt"]);
    } finally {
      await chmod(path.join(root, "ro"), 0o755).catch(() => undefined);
      if (restoredRoot !== undefined) await chmod(path.join(restoredRoot, "ro"), 0o755).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports SNAPSHOT_IO for a missing content blob and a corrupt manifest", async () => {
    const { dir, root, ws } = await scratch();
    try {
      await writeFile(path.join(root, "a.txt"), "a");
      const blobs = new MemoryBlobStore();
      const snaps = new MemoryWorkspaceSnapshots(blobs, { restoreParent: dir });
      const { snapshotId } = await snaps.snapshot(LOCAL_OWNER, { runId: "r", workspace: ws });
      const prefix = `snapshots/r/${snapshotId}`;
      const { keys } = await blobs.list(LOCAL_OWNER, parseBlobKey(`${prefix}/content`));
      await blobs.delete(LOCAL_OWNER, keys[0]!);
      await expect(snaps.restore(LOCAL_OWNER, { runId: "r", snapshotId })).rejects.toMatchObject({ code: "SNAPSHOT_IO", runId: "r" });
      await blobs.put(LOCAL_OWNER, parseBlobKey(`${prefix}/manifest.json`), Buffer.from("{nope"));
      await expect(snaps.restore(LOCAL_OWNER, { runId: "r", snapshotId })).rejects.toMatchObject({ code: "SNAPSHOT_IO", runId: "r" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
