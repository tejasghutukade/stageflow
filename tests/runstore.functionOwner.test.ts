import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { SqliteFunctionStore } from "../src/runstore/sqlite/functionStore.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";

const OTHER = ownerScope("other");
const KEY = "project-key";
const OTHER_KEY = "other-project";
const TABLES = ["function_definitions", "function_revisions", "function_pins", "function_invocations"] as const;

/** A store at schema 43 (0.73.34) holding one function with a revision, a pin and an invocation. */
function storeAt43(): Database.Database {
  const db = new Database(":memory:");
  applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((m) => m.version <= 43) });
  const at = "2026-01-01T00:00:00.000Z";
  db.prepare(
    `INSERT INTO function_definitions (project_key, function_id, current_revision, deleted, file_hash, issues_json, created_at, updated_at)
     VALUES (?, 'score', 1, 0, 'fh', '[]', ?, ?)`,
  ).run(KEY, at, at);
  db.prepare(
    `INSERT INTO function_revisions
       (project_key, function_id, revision, definition_json, yaml_text, source_hash, contract_version, source, author, summary, created_at)
     VALUES (?, 'score', 1, '{"id":"score","kind":"tool"}', 'yaml-1', 'sh', 1, 'file', NULL, 'Added', ?)`,
  ).run(KEY, at);
  db.prepare(
    `INSERT INTO function_pins (project_key, scope, scope_id, function_id, revision, source_hash, contract_version, pinned_at)
     VALUES (?, 'run', 'run-1', 'score', 1, 'sh', 1, ?)`,
  ).run(KEY, at);
  db.prepare(
    `INSERT INTO function_invocations (id, project_key, function_id, revision, source_hash, kind, status, duration_ms, created_at)
     VALUES ('inv-1', ?, 'score', 1, 'sh', 'tool', 'succeeded', 4, ?)`,
  ).run(KEY, at);
  db.prepare(
    `INSERT INTO function_definitions (project_key, function_id, current_revision, deleted, file_hash, issues_json, created_at, updated_at)
     VALUES (?, 'score', 2, 0, 'fo', '[]', ?, ?)`,
  ).run(OTHER_KEY, at, at);
  for (const revision of [1, 2]) {
    db.prepare(
      `INSERT INTO function_revisions
         (project_key, function_id, revision, definition_json, yaml_text, source_hash, contract_version, source, author, summary, created_at)
       VALUES (?, 'score', ?, '{"id":"score","kind":"tool"}', ?, 'sh', 1, 'console', 'ana', NULL, ?)`,
    ).run(OTHER_KEY, revision, `other-${revision}`, at);
  }
  db.prepare(
    `INSERT INTO function_pins (project_key, scope, scope_id, function_id, revision, source_hash, contract_version, pinned_at)
     VALUES (?, 'session', 's-1', 'score', 2, 'sh', 1, ?)`,
  ).run(OTHER_KEY, at);
  return db;
}

describe("migration 044 (function owner)", () => {
  it("keeps every function row as the local owner and keys them per owner", async () => {
    const db = storeAt43();
    applyPendingMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(47);
    for (const table of TABLES) {
      expect(db.prepare(`SELECT DISTINCT owner_scope FROM ${table}`).all(), table).toEqual([{ owner_scope: "local" }]);
    }
    expect(
      TABLES.map((table) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n),
    ).toEqual([2, 3, 2, 1]);
    expect(() =>
      db.prepare(
        `INSERT INTO function_revisions (project_key, function_id, revision, definition_json, yaml_text, source_hash, contract_version, source, created_at)
         VALUES ('k', 'f', 1, '{}', 'y', 'h', 1, 'bogus', 'now')`,
      ).run(),
    ).toThrow(/CHECK constraint/);
    expect(() =>
      db.prepare(
        `INSERT INTO function_pins (project_key, scope, scope_id, function_id, revision, source_hash, contract_version, pinned_at)
         VALUES ('k', 'bogus', 's', 'f', 1, 'h', 1, 'now')`,
      ).run(),
    ).toThrow(/CHECK constraint/);
    const index = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'function_invocations_function'`).get() as {
      sql: string;
    };
    expect(index.sql).toContain("owner_scope");

    const store = new SqliteFunctionStore(db);
    expect(await store.getDefinition(LOCAL_OWNER, KEY, "score")).toMatchObject({ currentRevision: 1, fileHash: "fh" });
    expect((await store.getRevision(LOCAL_OWNER, KEY, "score", 1))?.yaml).toBe("yaml-1");
    expect((await store.getPin(LOCAL_OWNER, KEY, "run", "run-1", "score"))?.revision).toBe(1);
    expect((await store.listInvocations(LOCAL_OWNER, KEY, "score")).map((row) => row.id)).toEqual(["inv-1"]);
    expect((await store.listRevisions(LOCAL_OWNER, OTHER_KEY, "score")).map((row) => [row.revision, row.author])).toEqual([
      [1, "ana"],
      [2, "ana"],
    ]);
    expect((await store.getPin(LOCAL_OWNER, OTHER_KEY, "session", "s-1", "score"))?.revision).toBe(2);

    expect(await store.saveRevision(OTHER, KEY, {
      definition: { id: "score", name: "score", kind: "tool", source: "" } as never,
      yaml: "theirs",
      sourceHash: "x",
      contractVersion: 1,
      source: "api",
      now: "2026-01-02T00:00:00.000Z",
      fileHash: "g",
    })).toBe(1);
    expect((await store.getRevision(LOCAL_OWNER, KEY, "score", 1))?.yaml).toBe("yaml-1");
    db.close();
  });
});
