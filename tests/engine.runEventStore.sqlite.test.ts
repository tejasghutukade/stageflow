import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations } from "../src/runstore/sqlite/migrations/index.js";
import { SqliteRunEventStore } from "../src/runstore/sqlite/runEventStore.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { applySchemaThrough } from "./helpers/schemaAtVersion.js";
import { defineRunEventStoreConformance, scheduled, started } from "../src/conformance/runEventStoreConformance.js";

function insertRun(db: Database.Database, ownerId: string, runId: string): void {
  db.prepare(
    `INSERT INTO runs (run_id, pipeline_id, task_yaml, status, created_at, updated_at, owner_scope)
     VALUES (?, 'p', '', 'running', '2026-12-02T10:00:00.000Z', '2026-12-02T10:00:00.000Z', ?)`,
  ).run(runId, ownerId);
}

defineRunEventStoreConformance("sqlite", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-run-events-"));
  const db = new Database(path.join(dir, "state.db"));
  applyPendingMigrations(db);
  return {
    store: new SqliteRunEventStore(db),
    createRun: (owner, runId) => insertRun(db, owner.id, runId),
    dispose: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
});

describe("migration 035 run events", () => {
  it("applies on a store at version 34 and on a fresh store", () => {
    const old = new Database(":memory:");
    applySchemaThrough(old, 34);
    applyPendingMigrations(old);
    expect(
      (old.prepare("PRAGMA table_info(run_events)").all() as Array<{ name: string }>).map((c) => c.name),
    ).toEqual(["run_id", "seq", "at", "v", "type", "payload_json"]);
    old.close();
    const fresh = new Database(":memory:");
    applyPendingMigrations(fresh);
    expect(fresh.prepare("SELECT count(*) AS n FROM run_events").get()).toEqual({ n: 0 });
    fresh.close();
  });
});

describe("run deletion", () => {
  it("deletes the run's events", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-run-events-del-"));
    try {
      const store = new SqliteRunStore(root, { openerMode: "migrate" });
      const db = (store as unknown as { db: Database.Database }).db;
      insertRun(db, LOCAL_OWNER.id, "r1");
      await store.runEvents.append(LOCAL_OWNER, "r1", 0, [started(), scheduled()]);
      await store.deleteRun(LOCAL_OWNER, "r1");
      expect(db.prepare("SELECT count(*) AS n FROM run_events").get()).toEqual({ n: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
