import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations } from "../src/runstore/sqlite/migrations/index.js";
import { SqliteTimerStore } from "../src/runstore/sqlite/timerStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { timerStoreConformance } from "./helpers/timerStoreConformance.js";

function migratedDb(): Database.Database {
  const db = new Database(":memory:");
  applyPendingMigrations(db);
  return db;
}

timerStoreConformance("memory", () => new MemoryTimerStore());
timerStoreConformance("sqlite", () => new SqliteTimerStore(migratedDb()));

describe("timers migration", () => {
  it("creates the timers table on a fresh store", () => {
    const db = migratedDb();
    const cols = db.prepare("PRAGMA table_info(timers)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual([
      "owner_scope", "timer_id", "kind", "due_at", "payload_json", "version", "claim_token", "claim_expires_at",
    ]);
  });

  it("upgrades a store at the previous schema version (0.71.x: version 35 and below)", () => {
    const db = new Database(":memory:");
    // Apply everything below the timers migration, as an older store would have it.
    applyPendingMigrations(db, { migrations: undefined });
    db.exec("DROP TABLE timers");
    db.prepare("DELETE FROM schema_migrations WHERE version = 36").run();
    db.pragma("user_version = 35");
    applyPendingMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(36);
    expect(() => db.prepare("SELECT * FROM timers").all()).not.toThrow();
  });
});
