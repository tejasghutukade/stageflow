import { describe, expect, it } from "vitest";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryWorkspaceSnapshots } from "../src/toolExecutor/memoryWorkspaceSnapshots.js";
import { LocalWorkspaceSnapshots, bindWorkspaceSnapshots } from "../src/toolExecutor/workspaceSnapshots.js";
import { workspaceSnapshotsConformance } from "./helpers/workspaceSnapshotsConformance.js";

workspaceSnapshotsConformance("local", () => new LocalWorkspaceSnapshots(), {
  copiesContent: false,
  discardInvalidatesRestore: false,
  keepsModes: true,
});

workspaceSnapshotsConformance(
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
