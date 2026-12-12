import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseBlobKey, type BlobKey } from "../blobs/blobKey.js";
import { readBlobBytes, type BlobStore } from "../blobs/blobStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ToolWorkspace } from "./types.js";
import { WorkspaceSnapshotError, type WorkspaceSnapshots } from "./workspaceSnapshots.js";

type ManifestEntry = { path: string; type: "dir" } | { path: string; type: "file"; sha256: string };
type Manifest = { workspaceId: string; entries: Array<ManifestEntry & { mode: number }> };

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function walk(root: string, rel: string, out: Manifest["entries"], contents: Map<string, Buffer>): Promise<void> {
  const names = (await readdir(path.join(root, rel))).sort();
  for (const name of names) {
    const entryRel = rel === "" ? name : `${rel}/${name}`;
    const abs = path.join(root, entryRel);
    const info = await lstat(abs);
    const mode = info.mode & 0o7777;
    if (info.isDirectory()) {
      out.push({ path: entryRel, type: "dir", mode });
      await walk(root, entryRel, out, contents);
    } else if (info.isFile()) {
      const bytes = await readFile(abs);
      const digest = sha256(bytes);
      contents.set(digest, bytes);
      out.push({ path: entryRel, type: "file", sha256: digest, mode });
    }
  }
}

/**
 * Copies a workspace's files and folders into a `BlobStore` under `snapshots/<runId>/<snapshotId>/…`
 * and writes them into a new folder on restore. Symlinks are skipped. For the conformance suite and
 * tests of the engine's snapshot calls.
 */
export class MemoryWorkspaceSnapshots implements WorkspaceSnapshots {
  private readonly restored = new Map<string, string>();

  constructor(
    private readonly blobs: BlobStore,
    private readonly options: { restoreParent?: string } = {},
  ) {}

  private prefix(runId: string, snapshotId: string): BlobKey {
    return parseBlobKey(`snapshots/${runId}/${snapshotId}`);
  }

  async snapshot(owner: OwnerScope, input: { runId: string; workspace: ToolWorkspace }): Promise<{ snapshotId: string }> {
    const { runId, workspace } = input;
    try {
      const entries: Manifest["entries"] = [];
      const contents = new Map<string, Buffer>();
      await walk(workspace.root, "", entries, contents);
      const manifest: Manifest = { workspaceId: workspace.id, entries };
      const snapshotId = sha256(Buffer.from(JSON.stringify(manifest))).slice(0, 32);
      const prefix = this.prefix(runId, snapshotId);
      for (const [digest, bytes] of contents) {
        await this.blobs.put(owner, parseBlobKey(`${prefix}/content/${digest}`), bytes);
      }
      await this.blobs.put(owner, parseBlobKey(`${prefix}/manifest.json`), Buffer.from(JSON.stringify(manifest)));
      return { snapshotId };
    } catch (cause) {
      throw new WorkspaceSnapshotError("SNAPSHOT_IO", runId, { cause });
    }
  }

  async restore(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<{ workspace: ToolWorkspace }> {
    const { runId, snapshotId } = input;
    let manifest: Manifest;
    try {
      const stream = await this.blobs.get(owner, parseBlobKey(`${this.prefix(runId, snapshotId)}/manifest.json`));
      if (stream === undefined) throw new WorkspaceSnapshotError("SNAPSHOT_NOT_FOUND", runId);
      manifest = JSON.parse((await readBlobBytes(stream)).toString("utf8")) as Manifest;
    } catch (cause) {
      if (cause instanceof WorkspaceSnapshotError) throw cause;
      throw new WorkspaceSnapshotError("SNAPSHOT_IO", runId, { cause });
    }
    try {
      const slot = `${owner.id}\0${runId}\0${snapshotId}`;
      let root = this.restored.get(slot);
      if (root === undefined) {
        root = await mkdtemp(path.join(this.options.restoreParent ?? os.tmpdir(), "sf-restore-"));
        this.restored.set(slot, root);
      } else {
        for (const entry of manifest.entries) {
          if (entry.type === "dir") await chmod(path.join(root, ...entry.path.split("/")), 0o700).catch(() => undefined);
        }
        await rm(root, { recursive: true, force: true });
        await mkdir(root, { recursive: true });
      }
      const dirs: Array<{ abs: string; mode: number }> = [];
      for (const entry of manifest.entries) {
        const abs = path.join(root, ...entry.path.split("/"));
        if (entry.type === "dir") {
          await mkdir(abs, { recursive: true });
          dirs.push({ abs, mode: entry.mode });
          continue;
        }
        const stream = await this.blobs.get(
          owner,
          parseBlobKey(`${this.prefix(runId, snapshotId)}/content/${entry.sha256}`),
        );
        if (stream === undefined) throw new WorkspaceSnapshotError("SNAPSHOT_IO", runId);
        await writeFile(abs, await readBlobBytes(stream));
        await chmod(abs, entry.mode);
      }
      for (const dir of dirs.reverse()) await chmod(dir.abs, dir.mode);
      return { workspace: { owner, id: manifest.workspaceId, root } };
    } catch (cause) {
      if (cause instanceof WorkspaceSnapshotError) throw cause;
      throw new WorkspaceSnapshotError("SNAPSHOT_IO", runId, { cause });
    }
  }

  async discard(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<void> {
    try {
      await this.blobs.deletePrefix(owner, this.prefix(input.runId, input.snapshotId));
    } catch (cause) {
      throw new WorkspaceSnapshotError("SNAPSHOT_IO", input.runId, { cause });
    }
  }
}
