import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";

const roots: string[] = [];
const NOW = "2026-10-15T12:00:00.000Z";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function storeAt(version: number): Promise<Database.Database> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-migrate-041-"));
  roots.push(root);
  const db = new Database(path.join(root, "state.db"));
  db.pragma("foreign_keys = ON");
  applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((migration) => migration.version <= version) });
  return db;
}

function migrateTo41(db: Database.Database): void {
  applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((migration) => migration.version <= 41) });
}

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function primaryKey(db: Database.Database, table: string): string[] {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>;
  return columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
}

function seed(db: Database.Database): void {
  db.prepare(
    `INSERT INTO artifacts (key, owner_kind, owner_pipeline, owner_stage, project_root_id, id, title, kind, origin,
       current_version, created_at, updated_at, live_status, scope, status)
     VALUES ('p::stage:sales:report/doc', 'stage', 'sales', 'report', 'p', 'doc', 'Weekly needle', 'static.markdown',
       'published', 2, ?, ?, 'fresh', 'project', 'available')`,
  ).run(NOW, NOW);
  for (const version of [1, 2]) {
    db.prepare(
      `INSERT INTO artifact_versions (key, version, created_at, pinned, relative_path, storage, content_hash)
       VALUES ('p::stage:sales:report/doc', ?, ?, ?, 'body.md', 'store', ?)`,
    ).run(version, NOW, version === 1 ? 1 : 0, `hash-${version}`);
  }
  db.prepare(
    `INSERT INTO artifact_snapshots (artifact_key, binding_id, args_hash, value_json, fetched_at, duration_ms, status)
     VALUES ('p::stage:sales:report/doc', 'rows', 'h', '{"n":1}', ?, 3, 'ok')`,
  ).run(NOW);
  db.prepare(
    `INSERT INTO artifact_attempt_publishes (run_id, stage_id, attempt, artifact_key, version, unchanged, created_at)
     VALUES ('run-1', 'report', 1, 'p::stage:sales:report/doc', 2, 0, ?)`,
  ).run(NOW);
  db.prepare(
    `INSERT INTO artifact_origin_approvals (artifact_key, origins_hash, origins_json, approved_at, approved_by)
     VALUES ('p::stage:sales:report/doc', 'oh', '{}', ?, 'console')`,
  ).run(NOW);
  db.prepare(`INSERT INTO artifact_search_dirty (key) VALUES ('p::stage:sales:report/doc')`).run();
  db.prepare(
    `INSERT INTO artifact_fts (title, description, tags, summary, owner, body, project_root_id, key)
     VALUES ('Weekly needle', '', '', '', 'stage:sales:report', 'body text', 'p', 'p::stage:sales:report/doc')`,
  ).run();
}

const TABLES = [
  "artifacts",
  "artifact_versions",
  "artifact_snapshots",
  "artifact_attempt_publishes",
  "artifact_origin_approvals",
  "artifact_search_dirty",
] as const;

describe("migration 041", () => {
  it("keeps every artifact row and puts the owner scope in each primary key", async () => {
    const db = await storeAt(40);
    seed(db);
    const before = Object.fromEntries(TABLES.map((table) => [table, count(db, table)]));
    migrateTo41(db);

    expect(db.pragma("user_version", { simple: true })).toBe(41);
    for (const table of TABLES) expect(count(db, table), table).toBe(before[table]);
    expect(db.prepare(`SELECT title, live_status, current_version, owner_scope FROM artifacts`).get()).toEqual({
      title: "Weekly needle",
      live_status: "fresh",
      current_version: 2,
      owner_scope: "local",
    });
    expect(db.prepare(`SELECT version, pinned, content_hash FROM artifact_versions ORDER BY version`).all()).toEqual([
      { version: 1, pinned: 1, content_hash: "hash-1" },
      { version: 2, pinned: 0, content_hash: "hash-2" },
    ]);

    expect(primaryKey(db, "artifacts")).toEqual(["owner_scope", "key"]);
    expect(primaryKey(db, "artifact_versions")).toEqual(["owner_scope", "key", "version"]);
    expect(primaryKey(db, "artifact_snapshots")).toEqual(["owner_scope", "artifact_key", "binding_id", "args_hash"]);
    expect(primaryKey(db, "artifact_attempt_publishes")).toEqual(["owner_scope", "run_id", "stage_id", "attempt", "artifact_key"]);
    expect(primaryKey(db, "artifact_origin_approvals")).toEqual(["owner_scope", "artifact_key", "origins_hash"]);
    expect(primaryKey(db, "artifact_search_dirty")).toEqual(["owner_scope", "key"]);

    const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`).all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    for (const name of [
      "artifacts_project_updated",
      "artifacts_owner_id",
      "artifacts_indexed_run_status",
      "artifacts_scope_session",
      "idx_artifacts_owner",
      "artifact_versions_key_pinned",
      "idx_artifact_versions_owner",
      "idx_artifact_snapshots_owner",
      "idx_artifact_attempt_publishes_owner",
      "idx_artifact_origin_approvals_owner",
    ]) {
      expect(indexes, name).toContain(name);
    }
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%\\_owner' ESCAPE '\\'`).all()).toEqual([]);

    const foreignKeys = db.prepare(`PRAGMA foreign_key_list(artifact_versions)`).all() as Array<{
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }>;
    expect(foreignKeys.map((fk) => [fk.table, fk.from, fk.to, fk.on_delete])).toEqual([
      ["artifacts", "owner_scope", "owner_scope", "CASCADE"],
      ["artifacts", "key", "key", "CASCADE"],
    ]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("lets a second owner hold the same key, and deleting one owner's artifact keeps the other's", async () => {
    const db = await storeAt(40);
    seed(db);
    migrateTo41(db);
    db.prepare(
      `INSERT INTO artifacts (owner_scope, key, owner_kind, project_root_id, id, title, kind, origin, current_version, created_at, updated_at)
       VALUES ('other', 'p::stage:sales:report/doc', 'stage', 'p', 'doc', 'Theirs', 'static.markdown', 'published', 1, ?, ?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO artifact_versions (owner_scope, key, version, created_at) VALUES ('other', 'p::stage:sales:report/doc', 1, ?)`,
    ).run(NOW);
    expect(count(db, "artifacts")).toBe(2);

    db.prepare(`DELETE FROM artifacts WHERE owner_scope = 'other'`).run();
    expect(db.prepare(`SELECT owner_scope, COUNT(*) AS n FROM artifact_versions GROUP BY owner_scope`).all()).toEqual([
      { owner_scope: "local", n: 2 },
    ]);
    db.prepare(`DELETE FROM artifacts WHERE owner_scope = 'local'`).run();
    expect(count(db, "artifact_versions")).toBe(0);
  });

  it("keeps the full-text rows and gives them the local owner", async () => {
    const db = await storeAt(40);
    seed(db);
    migrateTo41(db);
    const columns = (db.prepare(`PRAGMA table_info(artifact_fts)`).all() as Array<{ name: string }>).map((column) => column.name);
    expect(columns).toContain("owner_scope");
    expect(db.prepare(`SELECT key, owner_scope, body FROM artifact_fts`).all()).toEqual([
      { key: "p::stage:sales:report/doc", owner_scope: "local", body: "body text" },
    ]);
    expect(db.prepare(`SELECT key FROM artifact_fts WHERE artifact_fts MATCH '"needle"*'`).all()).toEqual([
      { key: "p::stage:sales:report/doc" },
    ]);
  });
});
