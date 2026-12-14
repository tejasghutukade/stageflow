import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations } from "../src/runstore/sqlite/migrations/index.js";
import { SqliteRevisionStore } from "../src/runstore/sqlite/revisionStore.js";
import { applySchemaThrough } from "./helpers/schemaAtVersion.js";
import { defineRevisionStoreConformance } from "../src/conformance/revisionStoreConformance.js";
import { MemoryRevisionStore } from "../src/catalog/memoryRevisionStore.js";

defineRevisionStoreConformance("sqlite", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-revision-store-"));
  const db = new Database(path.join(dir, "state.db"));
  applyPendingMigrations(db);
  return {
    store: new SqliteRevisionStore(db),
    dispose: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
});

defineRevisionStoreConformance("memory", () => ({ store: new MemoryRevisionStore() }));

describe("migration 034 catalog revisions", () => {
  it("adds the table and the run column on a store at version 33", () => {
    const db = new Database(":memory:");
    applySchemaThrough(db, 33);
    const before = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    expect(before.some((c) => c.name === "catalog_revision")).toBe(false);
    applyPendingMigrations(db);
    const after = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    expect(after.some((c) => c.name === "catalog_revision")).toBe(true);
    const table = db.prepare("PRAGMA table_info(catalog_revisions)").all() as Array<{ name: string }>;
    expect(table.map((c) => c.name)).toEqual([
      "owner_scope", "hash", "kind", "pipeline_id", "revision_json", "sources_json", "created_at",
    ]);
    db.close();
  });

  it("applies on a fresh store", () => {
    const db = new Database(":memory:");
    applyPendingMigrations(db);
    expect(db.prepare("SELECT count(*) AS n FROM catalog_revisions").get()).toEqual({ n: 0 });
    db.close();
  });
});
