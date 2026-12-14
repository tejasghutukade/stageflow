import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { defineIdentityStoreConformance } from "../src/conformance/identityStoreConformance.js";
import { MemoryIdentityStore } from "../src/identity/memoryStore.js";
import { ConsumerIdentityStore } from "../src/identity/store.js";
import { IDENTITY_SCHEMA_VERSION, SqliteIdentityStore } from "../src/runstore/sqlite/identityStore.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";

const open: SqliteIdentityStore[] = [];

afterEach(() => {
  for (const store of open.splice(0)) store.closeSync();
});

describe("identity store", () => {
  defineIdentityStoreConformance("memory", (now) => new MemoryIdentityStore(now));
  defineIdentityStoreConformance("sqlite", (now) => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-identity-store-"));
    const store = new SqliteIdentityStore(path.join(dir, "consumer-identity.db"), now);
    open.push(store);
    return store;
  });

  it("keeps closeAsync on the deprecated ConsumerIdentityStore", async () => {
    const store = new ConsumerIdentityStore(":memory:", "ws");
    await expect(store.closeAsync()).resolves.toBeUndefined();
  });

  it("migrates every table of a version 1 identity file and keeps its rows for the local owner", async () => {
    const file = v1File({});
    const before = rowCounts(file);
    expect(Object.values(before).every((count) => count === 1)).toBe(true);
    const store = new SqliteIdentityStore(file);
    open.push(store);
    expect((await store.listConnections(LOCAL_OWNER, "ws")).map((row) => row.id)).toEqual(["app"]);
    await store.registerHandoff(ownerScope("other"), "ws", handoffConnection());
    expect(await store.listConnections(ownerScope("other"), "ws")).toHaveLength(1);
    store.closeSync();
    open.splice(open.indexOf(store), 1);

    const check = new Database(file, { readonly: true });
    expect(check.pragma("user_version", { simple: true })).toBe(IDENTITY_SCHEMA_VERSION);
    expect(check.pragma("foreign_key_check")).toEqual([]);
    for (const table of V1_TABLES) {
      const rows = check.prepare(`SELECT owner_scope, COUNT(*) AS n FROM ${table} GROUP BY owner_scope`).all() as Array<{ owner_scope: string; n: number }>;
      const local = rows.find((row) => row.owner_scope === "local")?.n ?? 0;
      expect({ table, local }).toEqual({ table, local: 1 });
    }
    expect(check.prepare("SELECT secret FROM identity_connections WHERE id = 'app' AND owner_scope = 'local'").get()).toEqual({ secret: "client-secret" });
    expect(check.prepare("SELECT refresh_secret, evidence_at FROM identity_sessions").get()).toEqual({ refresh_secret: "refresh", evidence_at: 5 });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'identity_v2_%'").all()).toEqual([]);
    check.close();
  });

  it("migrates an early version 1 file that predates the step-up table and the later columns", async () => {
    const file = v1File({ early: true });
    const store = new SqliteIdentityStore(file);
    open.push(store);
    expect((await store.listConnections(LOCAL_OWNER, "ws")).map((row) => row.id)).toEqual(["app"]);
    const check = new Database(file, { readonly: true });
    expect(check.pragma("user_version", { simple: true })).toBe(IDENTITY_SCHEMA_VERSION);
    expect(check.prepare("SELECT COUNT(*) AS n FROM identity_step_up").get()).toEqual({ n: 0 });
    expect(check.prepare("SELECT COUNT(*) AS n FROM identity_sessions WHERE owner_scope = 'local'").get()).toEqual({ n: 1 });
    expect(check.prepare("SELECT secret FROM identity_connections").get()).toEqual({ secret: null });
    check.close();
  });

  it("finishes an upgrade that an earlier release left half done", async () => {
    const file = v1File({});
    const db = new Database(file);
    db.exec("CREATE TABLE identity_v2_workspace (owner_scope TEXT NOT NULL, id TEXT NOT NULL)");
    db.close();
    const store = new SqliteIdentityStore(file);
    open.push(store);
    expect((await store.listConnections(LOCAL_OWNER, "ws")).map((row) => row.id)).toEqual(["app"]);
  });

  it("leaves a version 1 file untouched when its upgrade fails", () => {
    const file = v1File({ brokenAudit: true });
    const before = rowCounts(file);
    expect(() => new SqliteIdentityStore(file)).toThrow();
    const check = new Database(file, { readonly: true });
    expect(check.pragma("user_version", { simple: true })).toBe(1);
    expect(rowCounts(file)).toEqual(before);
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'identity_v2_%'").all()).toEqual([]);
    const columns = check.prepare("PRAGMA table_info(identity_connections)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "owner_scope")).toBe(false);
    check.close();
  });
});

const V1_TABLES = [
  "identity_workspace", "identity_connections", "identity_principals", "identity_sessions", "identity_grants", "identity_replays",
  "identity_bindings", "identity_audit", "identity_disclosures", "identity_oidc_transactions", "identity_step_up",
] as const;

function handoffConnection() {
  return {
    id: "app", issuer: "https://idp.example", agentId: "support", audience: "stageflow:ws:support",
    algorithms: ["ES256" as const], publicJwks: { keys: [{ kty: "EC", crv: "P-256", x: "aa", y: "bb" }] },
  };
}

function rowCounts(file: string): Record<string, number> {
  const db = new Database(file, { readonly: true });
  const counts: Record<string, number> = {};
  for (const table of V1_TABLES) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (exists) counts[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  db.close();
  return counts;
}

/**
 * A version 1 identity file as releases before 0.73.32 wrote it. `early` drops what later v1 releases added on
 * open (the step-up table and the ALTER TABLE columns). `brokenAudit` leaves out a column v2 requires, so the
 * upgrade fails partway.
 */
function v1File(options: { early?: boolean; brokenAudit?: boolean }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sf-identity-migrate-"));
  const file = path.join(dir, "consumer-identity.db");
  const db = new Database(file);
  const late = (sql: string) => (options.early ? "" : sql);
  db.exec(`
    CREATE TABLE identity_workspace (id TEXT PRIMARY KEY);
    CREATE TABLE identity_connections (
      workspace TEXT NOT NULL, id TEXT NOT NULL, config TEXT NOT NULL, ${late("secret TEXT,")} active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(workspace, id), FOREIGN KEY(workspace) REFERENCES identity_workspace(id));
    CREATE TABLE identity_principals (
      workspace TEXT NOT NULL, id TEXT NOT NULL, connection TEXT NOT NULL, subject TEXT NOT NULL,
      account TEXT NOT NULL, mapping_source TEXT NOT NULL, permission TEXT NOT NULL,
      revision INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(workspace, id), UNIQUE(workspace, connection, subject),
      FOREIGN KEY(workspace, connection) REFERENCES identity_connections(workspace, id));
    CREATE TABLE identity_sessions (
      workspace TEXT NOT NULL, id TEXT NOT NULL, principal TEXT NOT NULL, agent TEXT NOT NULL,
      expires INTEGER NOT NULL, principal_revision INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      ${late("parent_session TEXT, evidence_at INTEGER, refresh_secret TEXT,")}
      PRIMARY KEY(workspace, id), FOREIGN KEY(workspace, principal) REFERENCES identity_principals(workspace, id));
    CREATE TABLE identity_grants (
      workspace TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL, actions TEXT NOT NULL,
      resources TEXT, expires INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      ${late("assurance TEXT, elevated_assurance TEXT, elevated_until INTEGER,")}
      PRIMARY KEY(workspace, id), UNIQUE(workspace, session),
      FOREIGN KEY(workspace, session) REFERENCES identity_sessions(workspace, id));
    CREATE TABLE identity_replays (
      workspace TEXT NOT NULL, connection TEXT NOT NULL, assertion TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(workspace, connection, assertion),
      FOREIGN KEY(workspace, connection) REFERENCES identity_connections(workspace, id));
    CREATE TABLE identity_bindings (
      workspace TEXT NOT NULL, conversation TEXT NOT NULL, session TEXT NOT NULL, agent TEXT NOT NULL,
      revision INTEGER NOT NULL, PRIMARY KEY(workspace, conversation),
      FOREIGN KEY(workspace, session) REFERENCES identity_sessions(workspace, id));
    CREATE TABLE identity_audit (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, principal TEXT, conversation TEXT,
      outcome TEXT NOT NULL, ${options.brokenAudit ? "" : "reason TEXT NOT NULL,"} at INTEGER NOT NULL,
      FOREIGN KEY(workspace) REFERENCES identity_workspace(id));
    CREATE TABLE identity_disclosures (
      workspace TEXT NOT NULL, session TEXT NOT NULL, resource TEXT NOT NULL, version TEXT NOT NULL,
      PRIMARY KEY(workspace, session, resource),
      FOREIGN KEY(workspace, session) REFERENCES identity_sessions(workspace, id));
    CREATE TABLE identity_oidc_transactions (
      workspace TEXT NOT NULL, state TEXT NOT NULL, connection TEXT NOT NULL, agent TEXT NOT NULL,
      verifier TEXT NOT NULL, nonce TEXT NOT NULL, redirect TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(workspace, state),
      FOREIGN KEY(workspace, connection) REFERENCES identity_connections(workspace, id));
    ${late(`CREATE TABLE identity_step_up (
      workspace TEXT NOT NULL, token_hash TEXT NOT NULL, session TEXT NOT NULL, agent TEXT NOT NULL,
      account TEXT NOT NULL, principal TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(workspace, token_hash),
      FOREIGN KEY(workspace, session) REFERENCES identity_sessions(workspace, id));`)}
  `);
  const config = JSON.stringify(handoffConnection());
  db.exec(`
    INSERT INTO identity_workspace(id) VALUES ('ws');
    INSERT INTO identity_connections(workspace, id, config, ${late("secret,")} active) VALUES ('ws', 'app', '${config}', ${late("'client-secret',")} 1);
    INSERT INTO identity_principals VALUES ('ws', 'p1', 'app', 'alice', 'acct', 'directory', '{}', 1, 1);
    INSERT INTO identity_sessions(workspace, id, principal, agent, expires, principal_revision, active ${late(", parent_session, evidence_at, refresh_secret")})
      VALUES ('ws', 's1', 'p1', 'support', 9999999999999, 1, 1 ${late(", NULL, 5, 'refresh'")});
    INSERT INTO identity_grants(workspace, id, session, actions, resources, expires, active)
      VALUES ('ws', 'g1', 's1', '["conversation:use"]', NULL, 9999999999999, 1);
    INSERT INTO identity_replays VALUES ('ws', 'app', 'assert-1', 9999999999999);
    INSERT INTO identity_bindings VALUES ('ws', 'chat', 's1', 'support', 1);
    INSERT INTO identity_audit(id, workspace, principal, conversation, outcome, ${options.brokenAudit ? "" : "reason,"} at)
      VALUES ('a1', 'ws', 'p1', 'chat', 'allow', ${options.brokenAudit ? "" : "'admitted',"} 1);
    INSERT INTO identity_disclosures VALUES ('ws', 's1', 'order-1', 'v1');
    INSERT INTO identity_oidc_transactions VALUES ('ws', 'state-1', 'app', 'support', 'verifier', 'nonce', 'https://cb', 9999999999999);
    ${late("INSERT INTO identity_step_up VALUES ('ws', 'hash-1', 's1', 'support', 'acct', 'p1', 9999999999999, 0);")}
  `);
  db.pragma("user_version = 1");
  db.close();
  return file;
}
