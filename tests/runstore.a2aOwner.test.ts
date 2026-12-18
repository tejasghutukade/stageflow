import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryA2aStore } from "../src/a2a/memoryStore.js";
import { parseObjectKey } from "../src/blobs/blobKey.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { A2aStorage, defaultA2aBlobStore } from "../src/a2a/storage.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { resolveStoreRoot } from "../src/runstore/paths.js";
import { SqliteA2aStore } from "../src/runstore/sqlite/a2aStore.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";

const OTHER = ownerScope("other");
const AT = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * A store at schema 45 (0.73.39) as the old A2A store left it: a completed task whose artifact
 * bytes are a loose file the row names, a context and a message tombstone. `standaloneColumns`
 * is whether the old store had opened it and added the run_stage columns.
 */
async function storeAt45(standaloneColumns: boolean): Promise<{ db: Database.Database; root: string; contentPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-migration-046-"));
  roots.push(root);
  const db = new Database(":memory:");
  applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((m) => m.version <= 45) });
  if (standaloneColumns) {
    db.exec(`ALTER TABLE a2a_tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'invoke'`);
    db.exec(`ALTER TABLE a2a_tasks ADD COLUMN result_stage_id TEXT`);
    db.exec(`ALTER TABLE a2a_tasks ADD COLUMN pinned_json TEXT`);
  }
  const contentPath = path.join(root, "a2a-artifacts", "task-1", "art-1");
  await mkdir(path.dirname(contentPath), { recursive: true });
  await writeFile(contentPath, "old bytes");
  db.prepare("INSERT INTO a2a_contexts (context_id, caller_id, created_at) VALUES ('ctx-1', 'caller-a', ?)").run(AT);
  db.prepare(
    `INSERT INTO a2a_tasks (task_id, context_id, caller_id, publication_id, publication_revision, submission_key, run_id, state, result_json, created_at, updated_at)
     VALUES ('task-1', 'ctx-1', 'caller-a', 'pub', 'rev', 'sub-1', 'run-1', 'completed', '{"summary":"done"}', ?, ?)`,
  ).run(AT, AT);
  db.prepare(
    `INSERT INTO a2a_messages (caller_id, message_id, task_id, operation, request_hash, outcome_json, created_at)
     VALUES ('caller-a', 'm-1', 'task-1', 'invoke', 'hash', '{"ok":true}', ?)`,
  ).run(AT);
  db.prepare(
    `INSERT INTO a2a_artifacts (artifact_id, task_id, name, media_type, size, content_path, hash, created_at)
     VALUES ('art-1', 'task-1', 'report.md', 'text/markdown', 9, ?, 'h', ?)`,
  ).run(contentPath, AT);
  return { db, root, contentPath };
}

describe("migration 046 (A2A owner and blob key)", () => {
  it.each([true, false])("keeps every A2A row as the local owner (run_stage columns present: %s)", async (standaloneColumns) => {
    const { db } = await storeAt45(standaloneColumns);
    applyPendingMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(46);
    for (const table of ["a2a_contexts", "a2a_tasks", "a2a_messages", "a2a_artifacts"]) {
      expect(db.prepare(`SELECT DISTINCT owner_scope FROM ${table}`).all(), table).toEqual([{ owner_scope: "local" }]);
    }
    const store = new SqliteA2aStore(db);
    expect(await store.getTask(LOCAL_OWNER, "task-1")).toMatchObject({ state: "completed", kind: "invoke", pinned_json: null });
    expect(await store.getTask(OTHER, "task-1")).toBeUndefined();
    expect(await store.getMessage(LOCAL_OWNER, "caller-a", "m-1")).toEqual({ taskId: "task-1", requestHash: "hash", outcome: { ok: true } });
    expect(await store.ensureContext(LOCAL_OWNER, "caller-a", "ctx-1", AT)).toBe("ctx-1");
    expect(await store.getArtifact(LOCAL_OWNER, "task-1", "art-1")).toMatchObject({ blob_key: null, name: "report.md" });
    expect(() =>
      db.prepare(
        `INSERT INTO a2a_artifacts (artifact_id, task_id, name, size, hash, created_at) VALUES ('bad', 'task-1', 'x', 1, 'h', ?)`,
      ).run(AT),
    ).toThrow(/CHECK constraint/);
    db.close();
  });
});

describe("A2A artifact content", () => {
  it("reads an artifact written before blob keys from its file, and removes the file with its task", async () => {
    const { db, contentPath } = await storeAt45(true);
    applyPendingMigrations(db);
    const storage = new A2aStorage(new SqliteA2aStore(db), new MemoryBlobStore());
    const row = (await storage.rows.getArtifact(LOCAL_OWNER, "task-1", "art-1"))!;
    expect((await storage.readArtifact(LOCAL_OWNER, row)).toString()).toBe("old bytes");

    expect(await storage.deleteByRunId(LOCAL_OWNER, "run-1")).toEqual({ removedTasks: 1 });
    expect(existsSync(contentPath)).toBe(false);
    db.close();
  });

  it("writes new content to the blob store under the row's blob key and deletes it with the task", async () => {
    const blobs = new MemoryBlobStore();
    const storage = new A2aStorage(new MemoryA2aStore(), blobs);
    await storage.rows.createTask(OTHER, {
      taskId: "t1", contextId: "c", callerId: "caller-a", publicationId: "p", publicationRevision: "r",
      submissionKey: "s", runId: "run-1", now: AT,
    });
    await storage.finish(OTHER, "t1", "completed", {
      summary: "done",
      artifacts: [{ name: "a.md", mediaType: "text/markdown", bytes: Buffer.from("new bytes") }],
    });
    const [row] = await storage.rows.listArtifacts(OTHER, "t1");
    expect(row).toMatchObject({ content_path: null, size: 9, media_type: "text/markdown" });
    expect(row!.blob_key).toBe(`a2a-artifacts/t1/${row!.artifact_id}`);
    expect((await storage.readArtifact(OTHER, row!)).toString()).toBe("new bytes");
    expect((await blobs.list(LOCAL_OWNER, parseObjectKey(row!.blob_key!))).keys).toEqual([]);

    await storage.deleteByRunId(OTHER, "run-1");
    expect(await blobs.head(OTHER, parseObjectKey(row!.blob_key!))).toBeUndefined();
  });

  it("removes the content it wrote when the task was already finished", async () => {
    const blobs = new MemoryBlobStore();
    const rows = new MemoryA2aStore();
    const storage = new A2aStorage(rows, blobs);
    await rows.createTask(LOCAL_OWNER, {
      taskId: "t1", contextId: "c", callerId: "caller-a", publicationId: "p", publicationRevision: "r",
      submissionKey: "s", runId: "run-1", now: AT,
    });
    // Another finish lands between this call's state check and its write.
    const finishTask = rows.finishTask.bind(rows);
    rows.finishTask = async (owner, taskId, finish) => {
      await finishTask(owner, taskId, { state: "canceled", resultJson: null, artifacts: [], now: AT });
      return finishTask(owner, taskId, finish);
    };
    await storage.finish(LOCAL_OWNER, "t1", "completed", { summary: "done", artifacts: [{ name: "a.md", bytes: Buffer.from("x") }] });
    expect(await rows.getTask(LOCAL_OWNER, "t1")).toMatchObject({ state: "canceled" });
    expect((await blobs.list(LOCAL_OWNER, parseObjectKey("a2a-artifacts/t1"))).keys).toEqual([]);
  });

  it("keeps local content in the store root's a2a-artifacts directory, where backups find it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-a2a-blobs-"));
    roots.push(root);
    const blobs = defaultA2aBlobStore(root);
    await blobs.put(LOCAL_OWNER, parseObjectKey("a2a-artifacts/t1/a1"), Buffer.from("x"));
    expect(existsSync(path.join(resolveStoreRoot(root), "a2a-artifacts", "t1", "a1"))).toBe(true);
  });
});
