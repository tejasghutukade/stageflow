import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { webhookDedupeKey } from "../src/inbound/webhookDedupeKey.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { SqliteInboundEventStore } from "../src/runstore/sqlite/inboundEventStore.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";
import { defineInboundEventStoreConformance } from "../src/conformance/inboundEventStoreConformance.js";

function migratedDb(): Database.Database {
  const db = new Database(":memory:");
  applyPendingMigrations(db);
  return db;
}

defineInboundEventStoreConformance("memory", () => new MemoryInboundEventStore());
defineInboundEventStoreConformance("sqlite", () => new SqliteInboundEventStore(migratedDb()));

describe("webhook dedupe key", () => {
  it("uses the first present header and rejects a bad Idempotency-Key", () => {
    expect(webhookDedupeKey({ "x-github-delivery": "gh-1", "webhook-id": "wh-1" })).toEqual({ key: "gh-1" });
    expect(webhookDedupeKey({ "idempotency-key": "own-1", "x-github-delivery": "gh-1" })).toEqual({ key: "own-1" });
    expect(webhookDedupeKey({ "x-gitlab-event-uuid": "gl-1" })).toEqual({ key: "gl-1" });
    expect(webhookDedupeKey({ "svix-id": "sv-1" })).toEqual({ key: "sv-1" });
    expect(webhookDedupeKey({})).toBeUndefined();
    expect(webhookDedupeKey({ "idempotency-key": "" })).toEqual({
      error: "Idempotency-Key must be 1 to 255 characters",
    });
    expect(webhookDedupeKey({ "idempotency-key": "x".repeat(256), "x-github-delivery": "gh-1" })).toEqual({
      error: "Idempotency-Key must be 1 to 255 characters",
    });
  });
});

describe("inbound events migration", () => {
  it("copies agent_inbound_events into inbound_events and drops the old table", async () => {
    const db = new Database(":memory:");
    applyPendingMigrations(db, {
      migrations: STORE_MIGRATIONS.filter((migration) => migration.version < 37),
    });
    db.prepare(
      `INSERT INTO agent_inbound_events (project_key, dedupe_key, received_at) VALUES (?, ?, ?)`,
    ).run("proj", "slack\0evt-1", "2026-01-01T00:00:00.000Z");
    applyPendingMigrations(db);
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_inbound_events'`).get()).toBeUndefined();
    const claim = await new SqliteInboundEventStore(db).claim(LOCAL_OWNER, {
      source: "agent:proj",
      dedupeKey: "slack\0evt-1",
      receivedAt: "2026-06-01T00:00:00.000Z",
      staleAfterMs: 60_000,
    });
    expect(claim.status).toBe("duplicate");
  });
});
