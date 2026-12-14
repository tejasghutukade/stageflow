import Database from "better-sqlite3";
import { IdentityStoreBase } from "../../identity/identityStoreBase.js";
import type { GrantAssurance, GrantInsert, IdentityTables, PrincipalRecord, ResolveRecord, SessionInsert } from "../../identity/identityTables.js";
import { IdentityListeners, IdentityStoreLogic } from "../../identity/storeOps.js";

export const IDENTITY_SCHEMA_VERSION = 2;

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

class SqliteIdentityTables implements IdentityTables {
  constructor(private readonly db: Database.Database) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  distinctWorkspaceIds(): string[] {
    return (this.db.prepare("SELECT DISTINCT id FROM identity_workspace").all() as Array<{ id: string }>).map((row) => row.id);
  }

  insertWorkspace(owner: string, workspaceId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO identity_workspace(owner_scope, id) VALUES (?, ?)").run(owner, workspaceId);
  }

  insertConnection(owner: string, workspace: string, id: string, config: string, secret: string | null, active: number): void {
    this.db.prepare("INSERT INTO identity_connections(owner_scope, workspace, id, config, secret, active) VALUES (?, ?, ?, ?, ?, ?)").run(owner, workspace, id, config, secret, active);
  }

  getConnection(owner: string, workspace: string, id: string): { id: string; config: string; secret: string | null; active: number } | undefined {
    return this.db.prepare("SELECT id, config, secret, active FROM identity_connections WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, id) as { id: string; config: string; secret: string | null; active: number } | undefined;
  }

  listConnections(owner: string, workspace: string) {
    return this.db.prepare("SELECT id, config, active FROM identity_connections WHERE owner_scope = ? AND workspace = ? ORDER BY id").all(owner, workspace) as Array<{ id: string; config: string; active: number }>;
  }

  updateConnection(owner: string, workspace: string, id: string, config: string, active: number): void {
    this.db.prepare("UPDATE identity_connections SET config = ?, active = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(config, active, owner, workspace, id);
  }

  updateConnectionSecret(owner: string, workspace: string, id: string, secret: string): void {
    this.db.prepare("UPDATE identity_connections SET secret = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(secret, owner, workspace, id);
  }

  deactivateConnection(owner: string, workspace: string, id: string): void {
    this.db.prepare("UPDATE identity_connections SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  getPrincipalBySubject(owner: string, workspace: string, connection: string, subject: string): PrincipalRecord | undefined {
    return this.db.prepare("SELECT id, connection, subject, account, mapping_source, permission, revision, active FROM identity_principals WHERE owner_scope = ? AND workspace = ? AND connection = ? AND subject = ?").get(owner, workspace, connection, subject) as PrincipalRecord | undefined;
  }

  upsertPrincipal(owner: string, workspace: string, id: string, connection: string, subject: string, account: string, mappingSource: string, permission: string): void {
    this.db.prepare(`INSERT INTO identity_principals(owner_scope, workspace, id, connection, subject, account, mapping_source, permission, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(owner_scope, workspace, connection, subject) DO UPDATE SET
      account = excluded.account, mapping_source = excluded.mapping_source, permission = excluded.permission, revision = revision + 1, active = 1`)
      .run(owner, workspace, id, connection, subject, account, mappingSource, permission);
  }

  updateLookupAccount(owner: string, workspace: string, id: string, account: string): void {
    this.db.prepare("UPDATE identity_principals SET account = ?, mapping_source = 'lookup', revision = revision + 1 WHERE owner_scope = ? AND workspace = ? AND id = ? AND active = 1").run(account, owner, workspace, id);
  }

  listPrincipals(owner: string, workspace: string): PrincipalRecord[] {
    return this.db.prepare("SELECT id, connection, subject, account, mapping_source, permission, revision, active FROM identity_principals WHERE owner_scope = ? AND workspace = ? ORDER BY subject").all(owner, workspace) as PrincipalRecord[];
  }

  deactivatePrincipal(owner: string, workspace: string, id: string): void {
    this.db.prepare("UPDATE identity_principals SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  insertSession(owner: string, workspace: string, row: SessionInsert): void {
    this.db.prepare(`INSERT INTO identity_sessions(owner_scope, workspace, id, principal, agent, expires, principal_revision, parent_session, evidence_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(owner, workspace, row.id, row.principal, row.agent, row.expires, row.principalRevision, row.parentSession ?? null, row.evidenceAt);
  }

  deactivateSession(owner: string, workspace: string, id: string): void {
    this.db.prepare("UPDATE identity_sessions SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  activeChildSessionIds(owner: string, workspace: string, parentId: string): string[] {
    return (this.db.prepare("SELECT id FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND parent_session = ? AND active = 1").all(owner, workspace, parentId) as Array<{ id: string }>).map((row) => row.id);
  }

  expiredSessionIds(owner: string, workspace: string, now: number): string[] {
    return (this.db.prepare("SELECT id FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND expires <= ?").all(owner, workspace, now) as Array<{ id: string }>).map((row) => row.id);
  }

  deleteBindingsForSession(owner: string, workspace: string, sessionId: string): void {
    this.db.prepare("DELETE FROM identity_bindings WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  deleteDisclosuresForSession(owner: string, workspace: string, sessionId: string): void {
    this.db.prepare("DELETE FROM identity_disclosures WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  deleteGrantsForSession(owner: string, workspace: string, sessionId: string): void {
    this.db.prepare("DELETE FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  deleteStepUpsForSession(owner: string, workspace: string, sessionId: string): void {
    this.db.prepare("DELETE FROM identity_step_up WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  deleteSession(owner: string, workspace: string, sessionId: string): void {
    this.db.prepare("DELETE FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, sessionId);
  }

  setEvidence(owner: string, workspace: string, sessionId: string, at: number): number {
    return this.db.prepare("UPDATE identity_sessions SET evidence_at = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(at, owner, workspace, sessionId).changes;
  }

  evidenceAt(owner: string, workspace: string, sessionId: string): number | null {
    const row = this.db.prepare("SELECT evidence_at FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, sessionId) as { evidence_at: number | null } | undefined;
    return row?.evidence_at ?? null;
  }

  setRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): number {
    return this.db.prepare("UPDATE identity_sessions SET refresh_secret = ? WHERE owner_scope = ? AND workspace = ? AND id = ?").run(token, owner, workspace, sessionId).changes;
  }

  sessionLink(owner: string, workspace: string, sessionId: string) {
    return this.db.prepare("SELECT refresh_secret, parent_session, active FROM identity_sessions WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, sessionId) as { refresh_secret: string | null; parent_session: string | null; active: number } | undefined;
  }

  latestSession(owner: string, workspace: string, principalId: string, agentId: string) {
    return this.db.prepare(`SELECT s.id, s.expires, g.active AS grant_active FROM identity_sessions s
      JOIN identity_grants g ON g.owner_scope = s.owner_scope AND g.workspace = s.workspace AND g.session = s.id
      WHERE s.owner_scope = ? AND s.workspace = ? AND s.principal = ? AND s.agent = ? ORDER BY s.rowid DESC LIMIT 1`)
      .get(owner, workspace, principalId, agentId) as { id: string; expires: number; grant_active: number } | undefined;
  }

  insertGrant(owner: string, workspace: string, row: GrantInsert): void {
    this.db.prepare(`INSERT INTO identity_grants(owner_scope, workspace, id, session, actions, resources, expires, assurance, elevated_assurance, elevated_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(owner, workspace, row.id, row.session, row.actions, row.resources, row.expires, row.assurance, row.elevatedAssurance ?? null, row.elevatedUntil ?? null);
  }

  deactivateGrant(owner: string, workspace: string, id: string): void {
    this.db.prepare("UPDATE identity_grants SET active = 0 WHERE owner_scope = ? AND workspace = ? AND id = ?").run(owner, workspace, id);
  }

  deactivateGrantsForSession(owner: string, workspace: string, sessionId: string): void {
    this.db.prepare("UPDATE identity_grants SET active = 0 WHERE owner_scope = ? AND workspace = ? AND session = ?").run(owner, workspace, sessionId);
  }

  grantSession(owner: string, workspace: string, id: string) {
    return this.db.prepare("SELECT session FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, id) as { session: string } | undefined;
  }

  grantById(owner: string, workspace: string, id: string): GrantAssurance | undefined {
    return this.db.prepare("SELECT assurance, elevated_assurance, elevated_until FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND id = ?").get(owner, workspace, id) as GrantAssurance | undefined;
  }

  activeGrantBySession(owner: string, workspace: string, sessionId: string): GrantAssurance | undefined {
    return this.db.prepare("SELECT assurance, elevated_assurance, elevated_until FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND session = ? AND active = 1").get(owner, workspace, sessionId) as GrantAssurance | undefined;
  }

  grantAssurance(owner: string, workspace: string, sessionId: string) {
    return this.db.prepare("SELECT assurance FROM identity_grants WHERE owner_scope = ? AND workspace = ? AND session = ?").get(owner, workspace, sessionId) as { assurance: string | null } | undefined;
  }

  elevateGrant(owner: string, workspace: string, sessionId: string, assurance: string, until: number): number {
    return this.db.prepare("UPDATE identity_grants SET elevated_assurance = ?, elevated_until = ? WHERE owner_scope = ? AND workspace = ? AND session = ? AND active = 1").run(assurance, until, owner, workspace, sessionId).changes;
  }

  insertReplay(owner: string, workspace: string, connection: string, assertion: string, expires: number): void {
    this.db.prepare("INSERT INTO identity_replays(owner_scope, workspace, connection, assertion, expires) VALUES (?, ?, ?, ?, ?)").run(owner, workspace, connection, assertion, expires);
  }

  deleteExpiredReplays(owner: string, workspace: string, now: number): void {
    this.db.prepare("DELETE FROM identity_replays WHERE owner_scope = ? AND workspace = ? AND expires <= ?").run(owner, workspace, now);
  }

  upsertBinding(owner: string, workspace: string, conversation: string, session: string, agent: string, revision: number): void {
    this.db.prepare(`INSERT INTO identity_bindings(owner_scope, workspace, conversation, session, agent, revision) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_scope, workspace, conversation) DO UPDATE SET session = excluded.session, agent = excluded.agent, revision = excluded.revision`)
      .run(owner, workspace, conversation, session, agent, revision);
  }

  binding(owner: string, workspace: string, conversation: string, session: string, agent: string) {
    return this.db.prepare("SELECT revision FROM identity_bindings WHERE owner_scope = ? AND workspace = ? AND conversation = ? AND session = ? AND agent = ?").get(owner, workspace, conversation, session, agent) as { revision: number } | undefined;
  }

  bindingFor(owner: string, workspace: string, conversation: string) {
    return this.db.prepare("SELECT session, agent FROM identity_bindings WHERE owner_scope = ? AND workspace = ? AND conversation = ?").get(owner, workspace, conversation) as { session: string; agent: string } | undefined;
  }

  insertAudit(owner: string, workspace: string, id: string, principal: string | null, conversation: string | null, outcome: string, reason: string, at: number): void {
    this.db.prepare("INSERT INTO identity_audit(owner_scope, id, workspace, principal, conversation, outcome, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(owner, id, workspace, principal, conversation, outcome, reason, at);
  }

  listAudit(owner: string, workspace: string, limit: number) {
    return this.db.prepare("SELECT principal, conversation, outcome, reason, at FROM identity_audit WHERE owner_scope = ? AND workspace = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(owner, workspace, limit) as Array<{ principal: string | null; conversation: string | null; outcome: string; reason: string; at: number }>;
  }

  upsertDisclosure(owner: string, workspace: string, session: string, resource: string, version: string): void {
    this.db.prepare(`INSERT INTO identity_disclosures(owner_scope, workspace, session, resource, version) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_scope, workspace, session, resource) DO UPDATE SET version = excluded.version`).run(owner, workspace, session, resource, version);
  }

  disclosures(owner: string, workspace: string, session: string) {
    return this.db.prepare("SELECT resource, version FROM identity_disclosures WHERE owner_scope = ? AND workspace = ? AND session = ?").all(owner, workspace, session) as Array<{ resource: string; version: string }>;
  }

  deleteExpiredOidc(owner: string, workspace: string, now: number): void {
    this.db.prepare("DELETE FROM identity_oidc_transactions WHERE owner_scope = ? AND workspace = ? AND expires <= ?").run(owner, workspace, now);
  }

  insertOidc(owner: string, workspace: string, state: string, connection: string, agent: string, verifier: string, nonce: string, redirect: string, expires: number): void {
    this.db.prepare("INSERT INTO identity_oidc_transactions(owner_scope, workspace, state, connection, agent, verifier, nonce, redirect, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(owner, workspace, state, connection, agent, verifier, nonce, redirect, expires);
  }

  consumeOidc(owner: string, workspace: string, state: string, now: number) {
    return this.db.prepare(`DELETE FROM identity_oidc_transactions WHERE owner_scope = ? AND workspace = ? AND state = ? AND expires > ?
      RETURNING connection, agent, verifier, nonce, redirect`).get(owner, workspace, state, now) as { connection: string; agent: string; verifier: string; nonce: string; redirect: string } | undefined;
  }

  deleteExpiredStepUp(owner: string, workspace: string, now: number): void {
    this.db.prepare("DELETE FROM identity_step_up WHERE owner_scope = ? AND workspace = ? AND expires <= ?").run(owner, workspace, now);
  }

  insertStepUp(owner: string, workspace: string, tokenHash: string, session: string, agent: string, account: string, principal: string, expires: number): void {
    this.db.prepare("INSERT INTO identity_step_up(owner_scope, workspace, token_hash, session, agent, account, principal, expires, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)").run(owner, workspace, tokenHash, session, agent, account, principal, expires);
  }

  stepUp(owner: string, workspace: string, tokenHash: string) {
    return this.db.prepare("SELECT session, agent, account, principal, expires, used FROM identity_step_up WHERE owner_scope = ? AND workspace = ? AND token_hash = ?").get(owner, workspace, tokenHash) as { session: string; agent: string; account: string; principal: string; expires: number; used: number } | undefined;
  }

  consumeStepUp(owner: string, workspace: string, tokenHash: string): number {
    return this.db.prepare("UPDATE identity_step_up SET used = 1 WHERE owner_scope = ? AND workspace = ? AND token_hash = ? AND used = 0").run(owner, workspace, tokenHash).changes;
  }

  resolve(owner: string, workspace: string, sessionId: string, agentId: string, now: number): ResolveRecord | undefined {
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

  servicePrincipals(owner: string, workspace: string) {
    return this.db.prepare(`SELECT p.connection, p.subject, p.permission, c.config FROM identity_principals p
      JOIN identity_connections c ON c.owner_scope = p.owner_scope AND c.workspace = p.workspace AND c.id = p.connection
      WHERE p.owner_scope = ? AND p.workspace = ? AND p.active = 1 AND c.active = 1 AND p.subject LIKE 'service:%'`)
      .all(owner, workspace) as Array<{ connection: string; subject: string; permission: string; config: string }>;
  }

  protection(owner: string, workspace: string, sessionId: string) {
    return this.db.prepare(`SELECT s.evidence_at AS evidenceAt, c.id AS connectionId, c.config FROM identity_sessions s
      JOIN identity_principals p ON p.owner_scope = s.owner_scope AND p.workspace = s.workspace AND p.id = s.principal
      JOIN identity_connections c ON c.owner_scope = p.owner_scope AND c.workspace = p.workspace AND c.id = p.connection
      WHERE s.owner_scope = ? AND s.workspace = ? AND s.id = ?`).get(owner, workspace, sessionId) as { evidenceAt: number | null; connectionId: string; config: string } | undefined;
  }
}

/** SQLite identity file at `$STAGEFLOW_HOME/identity/consumer-identity.db`. Same path and pragmas as before. */
export class SqliteIdentityStore extends IdentityStoreBase {
  private readonly db: Database.Database;
  private closed = false;

  constructor(filename: string, now: () => number = Date.now) {
    const db = openIdentityDatabase(filename);
    const listeners = new IdentityListeners();
    super(new IdentityStoreLogic(new SqliteIdentityTables(db), now, listeners), listeners);
    this.db = db;
  }

  closeSync(): void {
    this.release();
  }

  protected override release(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
