import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { defineIdentityStoreConformance } from "../src/conformance/identityStoreConformance.js";
import { MemoryIdentityStore } from "../src/identity/memoryStore.js";
import { IDENTITY_SCHEMA_VERSION, SqliteIdentityStore } from "../src/runstore/sqlite/identityStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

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

  it("migrates a version 1 identity file and keeps its rows for the local owner", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-identity-migrate-"));
    const file = path.join(dir, "consumer-identity.db");
    const db = new Database(file);
    db.exec(`
      CREATE TABLE identity_workspace (id TEXT PRIMARY KEY);
      CREATE TABLE identity_connections (
        workspace TEXT NOT NULL, id TEXT NOT NULL, config TEXT NOT NULL, secret TEXT, active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(workspace, id));
      CREATE TABLE identity_principals (
        workspace TEXT NOT NULL, id TEXT NOT NULL, connection TEXT NOT NULL, subject TEXT NOT NULL,
        account TEXT NOT NULL, mapping_source TEXT NOT NULL, permission TEXT NOT NULL,
        revision INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(workspace, id));
      CREATE TABLE identity_sessions (
        workspace TEXT NOT NULL, id TEXT NOT NULL, principal TEXT NOT NULL, agent TEXT NOT NULL,
        expires INTEGER NOT NULL, principal_revision INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        parent_session TEXT, evidence_at INTEGER, refresh_secret TEXT, PRIMARY KEY(workspace, id));
      CREATE TABLE identity_grants (
        workspace TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL, actions TEXT NOT NULL,
        resources TEXT, expires INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        assurance TEXT, elevated_assurance TEXT, elevated_until INTEGER, PRIMARY KEY(workspace, id));
      CREATE TABLE identity_replays (
        workspace TEXT NOT NULL, connection TEXT NOT NULL, assertion TEXT NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(workspace, connection, assertion));
      CREATE TABLE identity_bindings (
        workspace TEXT NOT NULL, conversation TEXT NOT NULL, session TEXT NOT NULL, agent TEXT NOT NULL,
        revision INTEGER NOT NULL, PRIMARY KEY(workspace, conversation));
      CREATE TABLE identity_audit (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, principal TEXT, conversation TEXT,
        outcome TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE identity_disclosures (
        workspace TEXT NOT NULL, session TEXT NOT NULL, resource TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY(workspace, session, resource));
      CREATE TABLE identity_oidc_transactions (
        workspace TEXT NOT NULL, state TEXT NOT NULL, connection TEXT NOT NULL, agent TEXT NOT NULL,
        verifier TEXT NOT NULL, nonce TEXT NOT NULL, redirect TEXT NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(workspace, state));
      CREATE TABLE identity_step_up (
        workspace TEXT NOT NULL, token_hash TEXT NOT NULL, session TEXT NOT NULL, agent TEXT NOT NULL,
        account TEXT NOT NULL, principal TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(workspace, token_hash));
      INSERT INTO identity_workspace(id) VALUES ('ws');
      INSERT INTO identity_connections(workspace, id, config, active) VALUES ('ws', 'app', '{"id":"app","issuer":"https://idp.example","agentId":"support","audience":"stageflow:ws:support","algorithms":["ES256"],"publicJwks":{"keys":[{"kty":"EC"}]}}', 1);
    `);
    db.pragma("user_version = 1");
    db.close();
    const store = new SqliteIdentityStore(file);
    open.push(store);
    const rows = await store.listConnections(LOCAL_OWNER, "ws");
    expect(rows.map((row) => row.id)).toEqual(["app"]);
    expect(store).toBeTruthy();
    const check = new Database(file, { readonly: true });
    expect(check.pragma("user_version", { simple: true })).toBe(IDENTITY_SCHEMA_VERSION);
    const columns = check.prepare("PRAGMA table_info(identity_connections)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "owner_scope")).toBe(true);
    check.close();
  });
});
