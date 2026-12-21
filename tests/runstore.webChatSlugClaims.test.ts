import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ownerScope } from "../src/owner/ownerScope.js";
import { SqliteAgentStore } from "../src/runstore/sqlite/agentStore.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";

function insertAgent(db: Database.Database, owner: string, projectKey: string, agentId: string, revisions: Array<{ slug?: string; at: string }>): void {
  db.prepare(
    `INSERT INTO agent_definitions (owner_scope, project_key, agent_id, current_revision, archived, file_hash, issues_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, 'fh', '[]', ?, ?)`,
  ).run(owner, projectKey, agentId, revisions.length, revisions[0]!.at, revisions.at(-1)!.at);
  revisions.forEach((revision, index) => {
    const definition = { id: agentId, web_chat: revision.slug ? { enabled: true, slug: revision.slug } : { enabled: false } };
    db.prepare(
      `INSERT INTO agent_revisions (owner_scope, project_key, agent_id, revision, definition_json, yaml_text, source, created_at)
       VALUES (?, ?, ?, ?, ?, 'yaml', 'console', ?)`,
    ).run(owner, projectKey, agentId, index + 1, JSON.stringify(definition), revision.at);
  });
}

describe("migration 047 (web chat slug claims)", () => {
  it("claims each current link for the agent that carried it first", async () => {
    const db = new Database(":memory:");
    applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((m) => m.version <= 46) });
    // Alice carried the link first; Bob copied it later. Carol rotated hers, so only her current link is claimed.
    insertAgent(db, "alice", "pa", "helper", [{ slug: "sharedslugabcdefgh", at: "2026-01-01T00:00:00.000Z" }]);
    insertAgent(db, "bob", "pb", "copy", [{ at: "2025-06-01T00:00:00.000Z" }, { slug: "sharedslugabcdefgh", at: "2026-02-01T00:00:00.000Z" }]);
    insertAgent(db, "carol", "pc", "own", [
      { slug: "carolsoldslugabcde", at: "2025-01-01T00:00:00.000Z" },
      { slug: "carolsnewslugabcde", at: "2025-03-01T00:00:00.000Z" },
    ]);
    insertAgent(db, "dave", "pd", "nolink", [{ at: "2025-01-01T00:00:00.000Z" }]);
    applyPendingMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(47);

    const store = new SqliteAgentStore(db);
    expect(await store.getWebChatSlugClaim("sharedslugabcdefgh")).toMatchObject({ owner: ownerScope("alice"), projectKey: "pa", agentId: "helper" });
    expect(await store.getWebChatSlugClaim("carolsnewslugabcde")).toMatchObject({ owner: ownerScope("carol"), agentId: "own", claimedAt: "2025-03-01T00:00:00.000Z" });
    expect(await store.getWebChatSlugClaim("carolsoldslugabcde")).toBeUndefined();
    expect((db.prepare(`SELECT COUNT(*) AS n FROM agent_web_chat_slugs`).get() as { n: number }).n).toBe(2);
  });
});
