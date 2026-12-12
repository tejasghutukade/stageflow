import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope } from "../../src/owner/ownerScope.js";
import type { ToolWorkspace } from "../../src/toolExecutor/types.js";
import { WorkspaceSnapshotError, type WorkspaceSnapshots } from "../../src/toolExecutor/workspaceSnapshots.js";

const OTHER = ownerScope("other");

type TreeEntry = { type: "dir" | "file"; content?: string; mode: number };

async function readTree(root: string, rel = ""): Promise<Record<string, TreeEntry>> {
  const tree: Record<string, TreeEntry> = {};
  for (const name of (await readdir(path.join(root, rel))).sort()) {
    const entryRel = rel === "" ? name : `${rel}/${name}`;
    const abs = path.join(root, entryRel);
    const info = await lstat(abs);
    if (info.isDirectory()) {
      tree[entryRel] = { type: "dir", mode: info.mode & 0o777 };
      Object.assign(tree, await readTree(root, entryRel));
    } else {
      tree[entryRel] = { type: "file", content: (await readFile(abs)).toString("utf8"), mode: info.mode & 0o777 };
    }
  }
  return tree;
}

export type WorkspaceSnapshotsConformanceOptions = {
  /** The implementation copies files, so the original folder may be deleted after `snapshot`. */
  copiesContent: boolean;
  /** `restore` of a discarded id fails with `SNAPSHOT_NOT_FOUND`. */
  discardInvalidatesRestore: boolean;
  /** File modes survive the round trip. */
  keepsModes: boolean;
};

/** Behaviour every `WorkspaceSnapshots` shares. `make` gets a scratch folder it may restore into. */
export function workspaceSnapshotsConformance(
  name: string,
  make: (scratch: string) => WorkspaceSnapshots,
  options: WorkspaceSnapshotsConformanceOptions,
): void {
  describe(`workspace snapshots conformance: ${name}`, () => {
    const scratches: string[] = [];
    afterEach(async () => {
      await Promise.all(scratches.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    });

    async function setup(): Promise<{ snapshots: WorkspaceSnapshots; workspace: ToolWorkspace; scratch: string }> {
      const scratch = await mkdtemp(path.join(os.tmpdir(), "sf-snap-conf-"));
      scratches.push(scratch);
      const root = path.join(scratch, "ws");
      await mkdir(path.join(root, "src", "deep"), { recursive: true });
      await mkdir(path.join(root, "empty"), { recursive: true });
      await writeFile(path.join(root, "a.txt"), "alpha");
      await writeFile(path.join(root, "src", "deep", "b.txt"), "bravo");
      await writeFile(path.join(root, "src", "empty.bin"), "");
      await writeFile(path.join(root, "run.sh"), "#!/bin/sh\n");
      await chmod(path.join(root, "run.sh"), 0o755);
      return { snapshots: make(scratch), workspace: { owner: LOCAL_OWNER, id: "ws-1", root }, scratch };
    }

    async function released(workspace: ToolWorkspace): Promise<void> {
      if (options.copiesContent) await rm(workspace.root, { recursive: true, force: true });
    }

    function expectSameTree(actual: Record<string, TreeEntry>, expected: Record<string, TreeEntry>): void {
      const strip = (tree: Record<string, TreeEntry>) =>
        Object.fromEntries(
          Object.entries(tree).map(([key, entry]) => [
            key,
            options.keepsModes ? entry : { type: entry.type, content: entry.content },
          ]),
        );
      expect(strip(actual)).toEqual(strip(expected));
    }

    it("round-trips files, empty files and empty folders", async () => {
      const { snapshots, workspace } = await setup();
      const before = await readTree(workspace.root);
      expect(before["empty"]).toEqual({ type: "dir", mode: expect.any(Number) });
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      expect(snapshotId).not.toBe("");
      await released(workspace);
      const { workspace: restored } = await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId });
      expect(restored.owner).toBe(LOCAL_OWNER);
      expect(restored.id).toBe(workspace.id);
      expectSameTree(await readTree(restored.root), before);
    });

    it("keeps file modes where the implementation keeps them", async () => {
      if (!options.keepsModes) return;
      const { snapshots, workspace } = await setup();
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      await released(workspace);
      const { workspace: restored } = await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId });
      expect((await lstat(path.join(restored.root, "run.sh"))).mode & 0o777).toBe(0o755);
    });

    it("snapshot twice for the same state gives one id", async () => {
      const { snapshots, workspace } = await setup();
      const first = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      const second = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      expect(second).toEqual(first);
    });

    it("restore twice returns the same files and does not fail", async () => {
      const { snapshots, workspace } = await setup();
      const before = await readTree(workspace.root);
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      await released(workspace);
      const first = await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId });
      const second = await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId });
      expect(second.workspace.root).toBe(first.workspace.root);
      expectSameTree(await readTree(second.workspace.root), before);
    });

    it("discard twice and discard of a missing id do not fail", async () => {
      const { snapshots, workspace } = await setup();
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      await snapshots.discard(LOCAL_OWNER, { runId: "run-1", snapshotId });
      await snapshots.discard(LOCAL_OWNER, { runId: "run-1", snapshotId });
      await snapshots.discard(LOCAL_OWNER, { runId: "run-1", snapshotId: "never-taken" });
    });

    it("restore of a discarded id is SNAPSHOT_NOT_FOUND", async () => {
      if (!options.discardInvalidatesRestore) return;
      const { snapshots, workspace } = await setup();
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      await snapshots.discard(LOCAL_OWNER, { runId: "run-1", snapshotId });
      const error = await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WorkspaceSnapshotError);
      expect(error).toMatchObject({ code: "SNAPSHOT_NOT_FOUND", runId: "run-1" });
    });

    it("restore of an id that was never taken is SNAPSHOT_NOT_FOUND and names the run", async () => {
      const { snapshots } = await setup();
      const error = await snapshots
        .restore(LOCAL_OWNER, { runId: "run-9", snapshotId: "never-taken" })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WorkspaceSnapshotError);
      expect(error).toMatchObject({ code: "SNAPSHOT_NOT_FOUND", runId: "run-9" });
      expect((error as Error).message).toContain("run-9");
    });

    it("another owner cannot restore or discard a snapshot", async () => {
      const { snapshots, workspace } = await setup();
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      const error = await snapshots.restore(OTHER, { runId: "run-1", snapshotId }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "SNAPSHOT_NOT_FOUND", runId: "run-1" });
      await snapshots.discard(OTHER, { runId: "run-1", snapshotId });
      await released(workspace);
      const { workspace: restored } = await snapshots.restore(LOCAL_OWNER, { runId: "run-1", snapshotId });
      expect(await readFile(path.join(restored.root, "a.txt"), "utf8")).toBe("alpha");
    });

    it("keeps runs apart", async () => {
      const { snapshots, workspace } = await setup();
      const { snapshotId } = await snapshots.snapshot(LOCAL_OWNER, { runId: "run-1", workspace });
      const error = await snapshots.restore(LOCAL_OWNER, { runId: "run-2", snapshotId }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "SNAPSHOT_NOT_FOUND", runId: "run-2" });
    });
  });
}
