import Database from "better-sqlite3";
import { sleepWithSignal } from "../../effect/time.js";
import { assertClaimed, IdentityStoreBase } from "../../identity/identityStoreBase.js";
import type { GrantAssurance, GrantInsert, IdentityRowReads, IdentityRows, IdentityTables, PrincipalRecord, ResolveRecord, SessionInsert } from "../../identity/identityTables.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { SerialQueue } from "../../identity/serialQueue.js";

export const IDENTITY_SCHEMA_VERSION = 2;

/** `better-sqlite3`'s own default. */
const BUSY_TIMEOUT_MS = 5_000;
const BUSY_RETRY_MS = 5;

const SCHEMA = `
CREATE TABLE identity_workspace (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  id TEXT NOT NULL,
  PRIMARY KEY (owner_scope, id)
);
CREATE TABLE identity_connections (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  config TEXT NOT NULL,
  secret TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (owner_scope, workspace, id),
  FOREIGN KEY (owner_scope, workspace) REFERENCES identity_workspace(owner_scope, id)
);
CREATE TABLE identity_principals (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  connection TEXT NOT NULL,
  subject TEXT NOT NULL,
  account TEXT NOT NULL,
  mapping_source TEXT NOT NULL,
  permission TEXT NOT NULL,
  revision INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (owner_scope, workspace, id),
  UNIQUE (owner_scope, workspace, connection, subject),
  FOREIGN KEY (owner_scope, workspace, connection) REFERENCES identity_connections(owner_scope, workspace, id)
);
CREATE TABLE identity_sessions (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  principal TEXT NOT NULL,
  agent TEXT NOT NULL,
  expires INTEGER NOT NULL,
  principal_revision INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  parent_session TEXT,
  evidence_at INTEGER,
  refresh_secret TEXT,
  PRIMARY KEY (owner_scope, workspace, id),
  FOREIGN KEY (owner_scope, workspace, principal) REFERENCES identity_principals(owner_scope, workspace, id)
);
CREATE TABLE identity_grants (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  session TEXT NOT NULL,
  actions TEXT NOT NULL,
  resources TEXT,
  expires INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  assurance TEXT,
  elevated_assurance TEXT,
  elevated_until INTEGER,
  PRIMARY KEY (owner_scope, workspace, id),
  UNIQUE (owner_scope, workspace, session),
  FOREIGN KEY (owner_scope, workspace, session) REFERENCES identity_sessions(owner_scope, workspace, id)
);
CREATE TABLE identity_replays (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  connection TEXT NOT NULL,
  assertion TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, workspace, connection, assertion),
  FOREIGN KEY (owner_scope, workspace, connection) REFERENCES identity_connections(owner_scope, workspace, id)
);
CREATE TABLE identity_bindings (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  conversation TEXT NOT NULL,
  session TEXT NOT NULL,
  agent TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, workspace, conversation),
  FOREIGN KEY (owner_scope, workspace, session) REFERENCES identity_sessions(owner_scope, workspace, id)
);
CREATE TABLE identity_audit (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  principal TEXT,
  conversation TEXT,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, id),
  FOREIGN KEY (owner_scope, workspace) REFERENCES identity_workspace(owner_scope, id)
);
CREATE TABLE identity_disclosures (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  session TEXT NOT NULL,
  resource TEXT NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY (owner_scope, workspace, session, resource),
  FOREIGN KEY (owner_scope, workspace, session) REFERENCES identity_sessions(owner_scope, workspace, id)
);
CREATE TABLE identity_oidc_transactions (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  state TEXT NOT NULL,
  connection TEXT NOT NULL,
  agent TEXT NOT NULL,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  redirect TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, workspace, state),
  FOREIGN KEY (owner_scope, workspace, connection) REFERENCES identity_connections(owner_scope, workspace, id)
);
CREATE TABLE identity_step_up (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  workspace TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  session TEXT NOT NULL,
  agent TEXT NOT NULL,
  account TEXT NOT NULL,
  principal TEXT NOT NULL,
  expires INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_scope, workspace, token_hash),
  FOREIGN KEY (owner_scope, workspace, session) REFERENCES identity_sessions(owner_scope, workspace, id)
);
`;

const TABLES = [
  "identity_step_up",
  "identity_oidc_transactions",
  "identity_disclosures",
  "identity_audit",
  "identity_bindings",
  "identity_replays",
  "identity_grants",
  "identity_sessions",
  "identity_principals",
  "identity_connections",
  "identity_workspace",
] as const;

function openIdentityDatabase(filename: string): Database.Database {
  const db = new Database(filename);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > IDENTITY_SCHEMA_VERSION) {
    db.close();
    throw new Error("Consumer identity schema is newer than this runtime");
  }
  try {
    if (version === 0) {
      db.exec(SCHEMA);
      db.pragma(`user_version = ${IDENTITY_SCHEMA_VERSION}`);
    } else if (version === 1) {
      upgradeV1(db);
    }
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }
  return db;
}

function column(db: Database.Database, table: string, name: string): string {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === name) ? name : "NULL";
}

/**
 * Rebuilds a v1 file's tables with `owner_scope` in their keys. The copy, the drops, the renames and the
 * version bump commit together, so an interrupted upgrade leaves the v1 file as it was. `foreign_keys`
 * must be switched off outside the transaction, because SQLite ignores that pragma inside one.
 */
function upgradeV1(db: Database.Database): void {
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      if ((db.pragma("user_version", { simple: true }) as number) !== 1) return;
      copyV1(db);
      db.pragma(`user_version = ${IDENTITY_SCHEMA_VERSION}`);
    }).immediate();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function hasTable(db: Database.Database, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function copyV1(db: Database.Database): void {
  // A file left by an upgrade that failed before this one was transactional may still hold these.
  for (const table of TABLES) db.exec(`DROP TABLE IF EXISTS identity_v2_${table.slice("identity_".length)}`);
  db.exec(SCHEMA.replaceAll("identity_", "identity_v2_"));
  const sessionParent = column(db, "identity_sessions", "parent_session");
  const sessionEvidence = column(db, "identity_sessions", "evidence_at");
  const sessionRefresh = column(db, "identity_sessions", "refresh_secret");
  const grantAssurance = column(db, "identity_grants", "assurance");
  const grantElevated = column(db, "identity_grants", "elevated_assurance");
  const grantUntil = column(db, "identity_grants", "elevated_until");
  const connectionSecret = column(db, "identity_connections", "secret");
  // v1 stamped user_version 1 from its first release and added later tables on open, so an older v1 file
  // can lack some of them. A missing table has no rows to copy.
  const copies: Array<[string, string]> = [
    ["identity_workspace", "INSERT INTO identity_v2_workspace (owner_scope, id) SELECT 'local', id FROM identity_workspace"],
    ["identity_connections", `INSERT INTO identity_v2_connections (owner_scope, workspace, id, config, secret, active)
      SELECT 'local', workspace, id, config, ${connectionSecret}, active FROM identity_connections`],
    ["identity_principals", `INSERT INTO identity_v2_principals (owner_scope, workspace, id, connection, subject, account, mapping_source, permission, revision, active)
      SELECT 'local', workspace, id, connection, subject, account, mapping_source, permission, revision, active FROM identity_principals`],
    ["identity_sessions", `INSERT INTO identity_v2_sessions (owner_scope, workspace, id, principal, agent, expires, principal_revision, active, parent_session, evidence_at, refresh_secret)
      SELECT 'local', workspace, id, principal, agent, expires, principal_revision, active, ${sessionParent}, ${sessionEvidence}, ${sessionRefresh} FROM identity_sessions`],
    ["identity_grants", `INSERT INTO identity_v2_grants (owner_scope, workspace, id, session, actions, resources, expires, active, assurance, elevated_assurance, elevated_until)
      SELECT 'local', workspace, id, session, actions, resources, expires, active, ${grantAssurance}, ${grantElevated}, ${grantUntil} FROM identity_grants`],
    ["identity_replays", `INSERT INTO identity_v2_replays (owner_scope, workspace, connection, assertion, expires)
      SELECT 'local', workspace, connection, assertion, expires FROM identity_replays`],
    ["identity_bindings", `INSERT INTO identity_v2_bindings (owner_scope, workspace, conversation, session, agent, revision)
      SELECT 'local', workspace, conversation, session, agent, revision FROM identity_bindings`],
    ["identity_audit", `INSERT INTO identity_v2_audit (owner_scope, id, workspace, principal, conversation, outcome, reason, at)
      SELECT 'local', id, workspace, principal, conversation, outcome, reason, at FROM identity_audit`],
    ["identity_disclosures", `INSERT INTO identity_v2_disclosures (owner_scope, workspace, session, resource, version)
      SELECT 'local', workspace, session, resource, version FROM identity_disclosures`],
    ["identity_oidc_transactions", `INSERT INTO identity_v2_oidc_transactions (owner_scope, workspace, state, connection, agent, verifier, nonce, redirect, expires)
      SELECT 'local', workspace, state, connection, agent, verifier, nonce, redirect, expires FROM identity_oidc_transactions`],
    ["identity_step_up", `INSERT INTO identity_v2_step_up (owner_scope, workspace, token_hash, session, agent, account, principal, expires, used)
      SELECT 'local', workspace, token_hash, session, agent, account, principal, expires, used FROM identity_step_up`],
  ];
  for (const [table, sql] of copies) if (hasTable(db, table)) db.exec(sql);
  for (const table of TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  for (const table of [...TABLES].reverse()) db.exec(`ALTER TABLE identity_v2_${table.slice("identity_".length)} RENAME TO ${table}`);
}

/** Runs each statement when called. Only `SqliteIdentityTables` hands one out, inside an open transaction. */
class SqliteIdentityRows implements IdentityRows {
  constructor(private readonly db: Database.Database) {}

  async insertConnection(owner: string, workspace: string, id: string, config: string, secret: string | null, active: number): Promise<void> {
    this.db.prepare("INSERT INTO identity_connections(owner_scope, workspace, id, config, secret, active) VALUES (?, ?, ?, ?, ?, ?)").run(owner, workspace, id, config, secret, active);
  }

  async getConnection(owner: string, workspace: string, id: string): Promise<{ id: string; config: string; secret: string | null; active: number } | undefined> {
    return this.db.prepare("SELECT id, config, secret, active FROM identity_connections WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, id) as { id: string; config: string; secret: string | null; active: number } | undefined;
  }

  async listConnections(owner: string, workspace: string) {
    return this.db.prepare("SELECT id, config, active FROM identity_connections WHERE owner_scope = ? AND workspace = ? ORDER BY id").all(owner, workspace) as Array<{ id: string; config: string; active: number }>;
  }

  async updateConnection(owner: string, workspace: string, id: string, config: string, active: number): Promise<void> {
    this.db.prepare("UPDATE identity_connections SET config = ?, active = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(config, active, owner, workspace, id);
  }

  async updateConnectionSecret(owner: string, workspace: string, id: string, secret: string): Promise<void> {
    this.db.prepare("UPDATE identity_connections SET secret = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(secret, owner, workspace, id);
  }

  async deactivateConnection(owner: string, workspace: string, id: string): Promise<void> {
    this.db.prepare("UPDATE identity_connections SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  async getPrincipalBySubject(owner: string, workspace: string, connection: string, subject: string): Promise<PrincipalRecord | undefined> {
    return this.db.prepare("SELECT id, connection, subject, account, mapping_source, permission, revision, active FROM identity_principals WHERE owner_scope = ? AND workspace = ? AND connection = ? AND subject = ?").get(owner, workspace, connection, subject) as PrincipalRecord | undefined;
  }

  async upsertPrincipal(owner: string, workspace: string, id: string, connection: string, subject: string, account: string, mappingSource: string, permission: string): Promise<void> {
    this.db.prepare(`INSERT INTO identity_principals(owner_scope, workspace, id, connection, subject, account, mapping_source, permission, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(owner_scope, workspace, connection, subject) DO UPDATE SET
      account = excluded.account, mapping_source = excluded.mapping_source, permission = excluded.permission, revision = revision + 1, active = 1`)
      .run(owner, workspace, id, connection, subject, account, mappingSource, permission);
  }

  async updateLookupAccount(owner: string, workspace: string, id: string, account: string): Promise<void> {
    this.db.prepare("UPDATE identity_principals SET account = ?, mapping_source = 'lookup', revision = revision + 1 WHERE owner_scope = ? AND workspace = ? AND id = ? AND active = 1").run(account, owner, workspace, id);
  }

  async listPrincipals(owner: string, workspace: string): Promise<PrincipalRecord[]> {
    return this.db.prepare("SELECT id, connection, subject, account, mapping_source, permission, revision, active FROM identity_principals WHERE owner_scope = ? AND workspace = ? ORDER BY subject").all(owner, workspace) as PrincipalRecord[];
  }

  async deactivatePrincipal(owner: string, workspace: string, id: string): Promise<void> {
    this.db.prepare("UPDATE identity_principals SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  async insertSession(owner: string, workspace: string, row: SessionInsert): Promise<void> {
    this.db.prepare(`INSERT INTO identity_sessions(owner_scope, workspace, id, principal, agent, expires, principal_revision, parent_session, evidence_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(owner, workspace, row.id, row.principal, row.agent, row.expires, row.principalRevision, row.parentSession ?? null, row.evidenceAt);
  }

  async deactivateSession(owner: string, workspace: string, id: string): Promise<void> {
    this.db.prepare("UPDATE identity_sessions SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  async activeChildSessionIds(owner: string, workspace: string, parentId: string): Promise<string[]> {
    return (this.db.prepare("SELECT id FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND parent_session = ? AND active = 1").all(owner, workspace, parentId) as Array<{ id: string }>).map((row) => row.id);
  }

  async expiredSessionIds(owner: string, workspace: string, now: number): Promise<string[]> {
    return (this.db.prepare("SELECT id FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND expires <= ?").all(owner, workspace, now) as Array<{ id: string }>).map((row) => row.id);
  }

  async deleteBindingsForSession(owner: string, workspace: string, sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM identity_bindings WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  async deleteDisclosuresForSession(owner: string, workspace: string, sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM identity_disclosures WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  async deleteGrantsForSession(owner: string, workspace: string, sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  async deleteStepUpsForSession(owner: string, workspace: string, sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM identity_step_up WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  async deleteSession(owner: string, workspace: string, sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, sessionId);
  }

  async setEvidence(owner: string, workspace: string, sessionId: string, at: number): Promise<number> {
    return this.db.prepare("UPDATE identity_sessions SET evidence_at = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(at, owner, workspace, sessionId).changes;
  }

  async evidenceAt(owner: string, workspace: string, sessionId: string): Promise<number | null> {
    const row = this.db.prepare("SELECT evidence_at FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, sessionId) as { evidence_at: number | null } | undefined;
    return row?.evidence_at ?? null;
  }

  async setRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): Promise<number> {
    return this.db.prepare("UPDATE identity_sessions SET refresh_secret = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(token, owner, workspace, sessionId).changes;
  }

  async sessionLink(owner: string, workspace: string, sessionId: string) {
    return this.db.prepare("SELECT refresh_secret, parent_session, active FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, sessionId) as { refresh_secret: string | null; parent_session: string | null; active: number } | undefined;
  }

  async latestSession(owner: string, workspace: string, principalId: string, agentId: string) {
    return this.db.prepare(`SELECT s.id, s.expires, g.active AS grant_active FROM identity_sessions s
      JOIN identity_grants g ON g.owner_scope = s.owner_scope AND g.workspace = s.workspace AND g.session = s.id
      WHERE s.owner_scope = ? AND s.workspace = ? AND s.principal = ? AND s.agent = ? ORDER BY s.rowid DESC LIMIT 1`)
      .get(owner, workspace, principalId, agentId) as { id: string; expires: number; grant_active: number } | undefined;
  }

  async insertGrant(owner: string, workspace: string, row: GrantInsert): Promise<void> {
    this.db.prepare(`INSERT INTO identity_grants(owner_scope, workspace, id, session, actions, resources, expires, assurance, elevated_assurance, elevated_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(owner, workspace, row.id, row.session, row.actions, row.resources, row.expires, row.assurance, row.elevatedAssurance ?? null, row.elevatedUntil ?? null);
  }

  async deactivateGrant(owner: string, workspace: string, id: string): Promise<void> {
    this.db.prepare("UPDATE identity_grants SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  async deactivateGrantsForSession(owner: string, workspace: string, sessionId: string): Promise<void> {
    this.db.prepare("UPDATE identity_grants SET active = 0 WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  async grantSession(owner: string, workspace: string, id: string) {
    return this.db.prepare("SELECT session FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, id) as { session: string } | undefined;
  }

  async grantById(owner: string, workspace: string, id: string): Promise<GrantAssurance | undefined> {
    return this.db.prepare("SELECT assurance, elevated_assurance, elevated_until FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, id) as GrantAssurance | undefined;
  }

  async activeGrantBySession(owner: string, workspace: string, sessionId: string): Promise<GrantAssurance | undefined> {
    return this.db.prepare("SELECT assurance, elevated_assurance, elevated_until FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND session = ? AND active = 1").get(owner, workspace, sessionId) as GrantAssurance | undefined;
  }

  async grantAssurance(owner: string, workspace: string, sessionId: string) {
    return this.db.prepare("SELECT assurance FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND session = ?").get(owner, workspace, sessionId) as { assurance: string | null } | undefined;
  }

  async elevateGrant(owner: string, workspace: string, sessionId: string, assurance: string, until: number): Promise<number> {
    return this.db.prepare("UPDATE identity_grants SET elevated_assurance = ?, elevated_until = ? WHERE owner_scope = ? AND workspace = ? AND session = ? AND active = 1").run(assurance, until, owner, workspace, sessionId).changes;
  }

  async insertReplay(owner: string, workspace: string, connection: string, assertion: string, expires: number): Promise<boolean> {
    return this.db.prepare(`INSERT INTO identity_replays(owner_scope, workspace, connection, assertion, expires) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_scope, workspace, connection, assertion) DO NOTHING`).run(owner, workspace, connection, assertion, expires).changes === 1;
  }

  async deleteExpiredReplays(owner: string, workspace: string, now: number): Promise<void> {
    this.db.prepare("DELETE FROM identity_replays WHERE owner_scope = ? AND workspace = ? AND expires <= ?").run(owner, workspace, now);
  }

  async upsertBinding(owner: string, workspace: string, conversation: string, session: string, agent: string, revision: number): Promise<void> {
    this.db.prepare(`INSERT INTO identity_bindings(owner_scope, workspace, conversation, session, agent, revision) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_scope, workspace, conversation) DO UPDATE SET session = excluded.session, agent = excluded.agent, revision = excluded.revision`)
      .run(owner, workspace, conversation, session, agent, revision);
  }

  async binding(owner: string, workspace: string, conversation: string, session: string, agent: string) {
    return this.db.prepare("SELECT revision FROM identity_bindings WHERE owner_scope = ? AND workspace = ? AND conversation = ? AND session = ? AND agent = ?").get(owner, workspace, conversation, session, agent) as { revision: number } | undefined;
  }

  async bindingFor(owner: string, workspace: string, conversation: string) {
    return this.db.prepare("SELECT session, agent FROM identity_bindings WHERE owner_scope = ? AND workspace = ? AND conversation = ?").get(owner, workspace, conversation) as { session: string; agent: string } | undefined;
  }

  async insertAudit(owner: string, workspace: string, id: string, principal: string | null, conversation: string | null, outcome: string, reason: string, at: number): Promise<void> {
    this.db.prepare("INSERT INTO identity_audit(owner_scope, id, workspace, principal, conversation, outcome, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(owner, id, workspace, principal, conversation, outcome, reason, at);
  }

  async listAudit(owner: string, workspace: string, limit: number) {
    return this.db.prepare("SELECT principal, conversation, outcome, reason, at FROM identity_audit WHERE owner_scope = ? AND workspace = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(owner, workspace, limit) as Array<{ principal: string | null; conversation: string | null; outcome: string; reason: string; at: number }>;
  }

  async upsertDisclosure(owner: string, workspace: string, session: string, resource: string, version: string): Promise<void> {
    this.db.prepare(`INSERT INTO identity_disclosures(owner_scope, workspace, session, resource, version) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_scope, workspace, session, resource) DO UPDATE SET version = excluded.version`).run(owner, workspace, session, resource, version);
  }

  async disclosures(owner: string, workspace: string, session: string) {
    return this.db.prepare("SELECT resource, version FROM identity_disclosures WHERE owner_scope = ? AND workspace = ? AND session = ?").all(owner, workspace, session) as Array<{ resource: string; version: string }>;
  }

  async deleteExpiredOidc(owner: string, workspace: string, now: number): Promise<void> {
    this.db.prepare("DELETE FROM identity_oidc_transactions WHERE owner_scope = ? AND workspace = ? AND expires <= ?").run(owner, workspace, now);
  }

  async insertOidc(owner: string, workspace: string, state: string, connection: string, agent: string, verifier: string, nonce: string, redirect: string, expires: number): Promise<void> {
    this.db.prepare("INSERT INTO identity_oidc_transactions(owner_scope, workspace, state, connection, agent, verifier, nonce, redirect, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(owner, workspace, state, connection, agent, verifier, nonce, redirect, expires);
  }

  async consumeOidc(owner: string, workspace: string, state: string, now: number) {
    return this.db.prepare(`DELETE FROM identity_oidc_transactions WHERE owner_scope = ? AND workspace = ? AND state = ? AND expires > ?
      RETURNING connection, agent, verifier, nonce, redirect`).get(owner, workspace, state, now) as { connection: string; agent: string; verifier: string; nonce: string; redirect: string } | undefined;
  }

  async deleteExpiredStepUp(owner: string, workspace: string, now: number): Promise<void> {
    this.db.prepare("DELETE FROM identity_step_up WHERE owner_scope = ? AND workspace = ? AND expires <= ?").run(owner, workspace, now);
  }

  async insertStepUp(owner: string, workspace: string, tokenHash: string, session: string, agent: string, account: string, principal: string, expires: number): Promise<void> {
    this.db.prepare("INSERT INTO identity_step_up(owner_scope, workspace, token_hash, session, agent, account, principal, expires, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)").run(owner, workspace, tokenHash, session, agent, account, principal, expires);
  }

  async stepUp(owner: string, workspace: string, tokenHash: string) {
    return this.db.prepare("SELECT session, agent, account, principal, expires, used FROM identity_step_up WHERE owner_scope = ? AND workspace = ? AND token_hash = ?").get(owner, workspace, tokenHash) as { session: string; agent: string; account: string; principal: string; expires: number; used: number } | undefined;
  }

  async consumeStepUp(owner: string, workspace: string, tokenHash: string): Promise<number> {
    return this.db.prepare("UPDATE identity_step_up SET used = 1 WHERE owner_scope = ? AND workspace = ? AND token_hash = ? AND used = 0").run(owner, workspace, tokenHash).changes;
  }

  async resolve(owner: string, workspace: string, sessionId: string, agentId: string, now: number): Promise<ResolveRecord | undefined> {
    return this.db.prepare(`SELECT p.id, p.connection, p.subject, p.account, p.mapping_source, p.permission, p.revision,
      s.expires AS session_expires, g.id AS grant_id, g.actions, g.resources, g.expires AS grant_expires
      FROM identity_sessions s
      JOIN identity_principals p ON p.owner_scope = s.owner_scope AND p.workspace = s.workspace AND p.id = s.principal
      JOIN identity_connections c ON c.owner_scope = p.owner_scope AND c.workspace = p.workspace AND c.id = p.connection
      JOIN identity_grants g ON g.owner_scope = s.owner_scope AND g.workspace = s.workspace AND g.session = s.id
      WHERE s.owner_scope = ? AND s.workspace = ? AND s.id = ? AND s.agent = ? AND s.active = 1 AND p.active = 1 AND c.active = 1
      AND g.active = 1 AND s.principal_revision = p.revision AND s.expires > ? AND g.expires > ?`)
      .get(owner, workspace, sessionId, agentId, now, now) as ResolveRecord | undefined;
  }

  async servicePrincipals(owner: string, workspace: string) {
    return this.db.prepare(`SELECT p.connection, p.subject, p.permission, c.config FROM identity_principals p
      JOIN identity_connections c ON c.owner_scope = p.owner_scope AND c.workspace = p.workspace AND c.id = p.connection
      WHERE p.owner_scope = ? AND p.workspace = ? AND p.active = 1 AND c.active = 1 AND p.subject LIKE 'service:%'`)
      .all(owner, workspace) as Array<{ connection: string; subject: string; permission: string; config: string }>;
  }

  async protection(owner: string, workspace: string, sessionId: string) {
    return this.db.prepare(`SELECT s.evidence_at AS evidenceAt, c.id AS connectionId, c.config FROM identity_sessions s
      JOIN identity_principals p ON p.owner_scope = s.owner_scope AND p.workspace = s.workspace AND p.id = s.principal
      JOIN identity_connections c ON c.owner_scope = p.owner_scope AND c.workspace = p.workspace AND c.id = p.connection
      WHERE s.owner_scope = ? AND s.workspace = ? AND s.id = ?`).get(owner, workspace, sessionId) as { evidenceAt: number | null; connectionId: string; config: string } | undefined;
  }
}

/**
 * One connection, shared by every call. `better-sqlite3` cannot hold its own transaction across an `await`, and any
 * statement on the connection joins whatever transaction is open. So `queue` runs one call at a time, from `BEGIN` to
 * `COMMIT` or `ROLLBACK`, and nothing reaches the connection around it.
 */
class SqliteIdentityTables implements IdentityTables {
  private readonly queue = new SerialQueue();
  private readonly rows: SqliteIdentityRows;

  constructor(private readonly db: Database.Database) {
    this.rows = new SqliteIdentityRows(db);
  }

  claimWorkspace(owner: string, workspaceId: string): Promise<boolean> {
    return this.queue.run(async () => {
      const state = this.claimState(owner, workspaceId);
      return state === "new" ? await this.within("BEGIN IMMEDIATE", async () => this.insertClaim(owner, workspaceId)) : state === "claimed";
    });
  }

  claimNow(owner: string, workspaceId: string): boolean {
    if (this.db.inTransaction) throw new Error("Identity database is busy with another call");
    const state = this.claimState(owner, workspaceId);
    return state === "new" ? this.db.transaction(() => this.insertClaim(owner, workspaceId)).immediate() : state === "claimed";
  }

  private insertClaim(owner: string, workspaceId: string): boolean {
    if (this.claimState(owner, workspaceId) === "refused") return false;
    this.db.prepare("INSERT OR IGNORE INTO identity_workspace(owner_scope, id) VALUES (?, ?)").run(owner, workspaceId);
    return true;
  }

  /** One file belongs to one workspace, whichever owner asks. */
  private claimState(owner: string, workspaceId: string): "claimed" | "refused" | "new" {
    const rows = this.db.prepare("SELECT owner_scope AS owner, id FROM identity_workspace").all() as Array<{ owner: string; id: string }>;
    if (rows.some((row) => row.id !== workspaceId)) return "refused";
    return rows.some((row) => row.owner === owner) ? "claimed" : "new";
  }

  read<T>(_owner: string, _workspace: string, fn: (rows: IdentityRowReads) => Promise<T>): Promise<T> {
    return this.queue.run(() => this.within("BEGIN", fn));
  }

  /** `IMMEDIATE` takes the write lock before the first read, so another process cannot write in between either. */
  transaction<T>(_owner: string, _workspace: string, fn: (rows: IdentityRows) => Promise<T>): Promise<T> {
    return this.queue.run(() => this.within("BEGIN IMMEDIATE", fn));
  }

  private async within<T>(begin: string, fn: (rows: IdentityRows) => Promise<T>): Promise<T> {
    await this.begin(begin);
    try {
      const result = await fn(this.rows);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite may have rolled back already. If this rollback fails, the next BEGIN fails too: later calls are refused.
      try { if (this.db.inTransaction) this.db.exec("ROLLBACK"); } catch { /* report the first error */ }
      throw error;
    }
  }

  /**
   * Waits for another connection's write lock without blocking this thread. When that connection is in this process,
   * its transaction needs the event loop to finish, so SQLite's own wait would hold it up until both gave up.
   */
  private async begin(sql: string): Promise<void> {
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      this.db.pragma("busy_timeout = 0");
      try {
        this.db.exec(sql);
        return;
      } catch (error) {
        if (!(error instanceof Database.SqliteError) || !error.code.startsWith("SQLITE_BUSY") || Date.now() >= deadline) throw error;
      } finally {
        this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      }
      await sleepWithSignal(BUSY_RETRY_MS);
    }
  }

  async close(): Promise<void> {
    this.closeNow();
  }

  closeNow(): void {
    if (this.db.open) this.db.close();
  }
}

/** SQLite identity file at `$STAGEFLOW_HOME/identity/consumer-identity.db`. Same path and pragmas as before. */
export class SqliteIdentityStore extends IdentityStoreBase {
  private readonly sqlite: SqliteIdentityTables;

  constructor(filename: string, now: () => number = Date.now) {
    const sqlite = new SqliteIdentityTables(openIdentityDatabase(filename));
    super(sqlite, now);
    this.sqlite = sqlite;
  }

  /** For whoever just opened the file, before any other call. */
  claimWorkspace(owner: OwnerScope, workspaceId: string): void {
    assertClaimed(workspaceId, (id) => this.sqlite.claimNow(owner.id, id));
  }

  /** Closes at once. A call still in progress is rolled back and rejects. */
  closeSync(): void {
    this.sqlite.closeNow();
  }
}
