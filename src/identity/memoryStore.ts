import { IdentityStoreBase } from "./identityStoreBase.js";
import type {
  ConnectionRecord,
  GrantAssurance,
  GrantInsert,
  IdentityTables,
  PrincipalRecord,
  ResolveRecord,
  SessionInsert,
} from "./identityTables.js";
import { IdentityListeners, IdentityStoreLogic } from "./storeOps.js";

type Scoped = { owner: string; workspace: string; rowid: number };

type Data = {
  nextRow: number;
  workspaces: Array<{ owner: string; id: string }>;
  connections: Array<ConnectionRecord & Scoped>;
  principals: Array<PrincipalRecord & Scoped>;
  sessions: Array<Scoped & {
    id: string; principal: string; agent: string; expires: number; principal_revision: number; active: number;
    parent_session: string | null; evidence_at: number | null; refresh_secret: string | null;
  }>;
  grants: Array<Scoped & {
    id: string; session: string; actions: string; resources: string | null; expires: number; active: number;
    assurance: string | null; elevated_assurance: string | null; elevated_until: number | null;
  }>;
  replays: Array<{ owner: string; workspace: string; connection: string; assertion: string; expires: number }>;
  bindings: Array<{ owner: string; workspace: string; conversation: string; session: string; agent: string; revision: number }>;
  audits: Array<Scoped & { id: string; principal: string | null; conversation: string | null; outcome: string; reason: string; at: number }>;
  disclosures: Array<{ owner: string; workspace: string; session: string; resource: string; version: string }>;
  oidc: Array<{ owner: string; workspace: string; state: string; connection: string; agent: string; verifier: string; nonce: string; redirect: string; expires: number }>;
  stepUps: Array<{ owner: string; workspace: string; token_hash: string; session: string; agent: string; account: string; principal: string; expires: number; used: number }>;
};

function empty(): Data {
  return {
    nextRow: 1, workspaces: [], connections: [], principals: [], sessions: [], grants: [], replays: [], bindings: [],
    audits: [], disclosures: [], oidc: [], stepUps: [],
  };
}

function conflict(table: string): never {
  throw new Error(`UNIQUE constraint failed: ${table}`);
}

class MemoryIdentityTables implements IdentityTables {
  private data: Data = empty();
  private depth = 0;

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    const snapshot = structuredClone(this.data);
    this.depth += 1;
    try {
      const result = fn();
      this.depth -= 1;
      return result;
    } catch (error) {
      this.depth -= 1;
      this.data = snapshot;
      throw error;
    }
  }

  private row(): number { return this.data.nextRow++; }

  private in(owner: string, workspace: string) {
    return <T extends { owner: string; workspace: string }>(row: T) => row.owner === owner && row.workspace === workspace;
  }

  distinctWorkspaceIds(): string[] {
    return [...new Set(this.data.workspaces.map((row) => row.id))];
  }

  insertWorkspace(owner: string, workspaceId: string): void {
    if (this.data.workspaces.some((row) => row.owner === owner && row.id === workspaceId)) return;
    this.data.workspaces.push({ owner, id: workspaceId });
  }

  insertConnection(owner: string, workspace: string, id: string, config: string, secret: string | null, active: number): void {
    if (this.data.connections.some((row) => row.owner === owner && row.workspace === workspace && row.id === id)) conflict("identity_connections");
    this.data.connections.push({ owner, workspace, id, config, secret, active, rowid: this.row() });
  }

  getConnection(owner: string, workspace: string, id: string): ConnectionRecord | undefined {
    const row = this.data.connections.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    return row ? { id: row.id, config: row.config, secret: row.secret, active: row.active } : undefined;
  }

  listConnections(owner: string, workspace: string) {
    return this.data.connections.filter(this.in(owner, workspace))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((row) => ({ id: row.id, config: row.config, active: row.active }));
  }

  updateConnection(owner: string, workspace: string, id: string, config: string, active: number): void {
    const row = this.data.connections.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    if (!row) return;
    row.config = config;
    row.active = active;
  }

  updateConnectionSecret(owner: string, workspace: string, id: string, secret: string): void {
    const row = this.data.connections.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    if (row) row.secret = secret;
  }

  deactivateConnection(owner: string, workspace: string, id: string): void {
    const row = this.data.connections.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    if (row) row.active = 0;
  }

  getPrincipalBySubject(owner: string, workspace: string, connection: string, subject: string): PrincipalRecord | undefined {
    const row = this.data.principals.find((item) => item.owner === owner && item.workspace === workspace && item.connection === connection && item.subject === subject);
    return row ? { id: row.id, connection: row.connection, subject: row.subject, account: row.account, mapping_source: row.mapping_source, permission: row.permission, revision: row.revision, active: row.active } : undefined;
  }

  upsertPrincipal(owner: string, workspace: string, id: string, connection: string, subject: string, account: string, mappingSource: string, permission: string): void {
    const existing = this.data.principals.find((item) => item.owner === owner && item.workspace === workspace && item.connection === connection && item.subject === subject);
    if (existing) {
      existing.account = account;
      existing.mapping_source = mappingSource;
      existing.permission = permission;
      existing.revision += 1;
      existing.active = 1;
      return;
    }
    if (this.data.principals.some((item) => item.owner === owner && item.workspace === workspace && item.id === id)) conflict("identity_principals");
    this.data.principals.push({ owner, workspace, id, connection, subject, account, mapping_source: mappingSource, permission, revision: 1, active: 1, rowid: this.row() });
  }

  updateLookupAccount(owner: string, workspace: string, id: string, account: string): void {
    const row = this.data.principals.find((item) => item.owner === owner && item.workspace === workspace && item.id === id && item.active === 1);
    if (!row) return;
    row.account = account;
    row.mapping_source = "lookup";
    row.revision += 1;
  }

  listPrincipals(owner: string, workspace: string): PrincipalRecord[] {
    return this.data.principals.filter(this.in(owner, workspace))
      .sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0))
      .map((row) => ({ id: row.id, connection: row.connection, subject: row.subject, account: row.account, mapping_source: row.mapping_source, permission: row.permission, revision: row.revision, active: row.active }));
  }

  deactivatePrincipal(owner: string, workspace: string, id: string): void {
    const row = this.data.principals.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    if (row) row.active = 0;
  }

  insertSession(owner: string, workspace: string, row: SessionInsert): void {
    if (this.data.sessions.some((item) => item.owner === owner && item.workspace === workspace && item.id === row.id)) conflict("identity_sessions");
    this.data.sessions.push({
      owner, workspace, id: row.id, principal: row.principal, agent: row.agent, expires: row.expires,
      principal_revision: row.principalRevision, active: 1, parent_session: row.parentSession ?? null,
      evidence_at: row.evidenceAt, refresh_secret: null, rowid: this.row(),
    });
  }

  deactivateSession(owner: string, workspace: string, id: string): void {
    const row = this.data.sessions.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    if (row) row.active = 0;
  }

  activeChildSessionIds(owner: string, workspace: string, parentId: string): string[] {
    return this.data.sessions.filter((row) => row.owner === owner && row.workspace === workspace && row.parent_session === parentId && row.active === 1).map((row) => row.id);
  }

  expiredSessionIds(owner: string, workspace: string, now: number): string[] {
    return this.data.sessions.filter((row) => row.owner === owner && row.workspace === workspace && row.expires <= now).map((row) => row.id);
  }

  deleteBindingsForSession(owner: string, workspace: string, sessionId: string): void {
    this.data.bindings = this.data.bindings.filter((row) => !(row.owner === owner && row.workspace === workspace && row.session === sessionId));
  }

  deleteDisclosuresForSession(owner: string, workspace: string, sessionId: string): void {
    this.data.disclosures = this.data.disclosures.filter((row) => !(row.owner === owner && row.workspace === workspace && row.session === sessionId));
  }

  deleteGrantsForSession(owner: string, workspace: string, sessionId: string): void {
    this.data.grants = this.data.grants.filter((row) => !(row.owner === owner && row.workspace === workspace && row.session === sessionId));
  }

  deleteStepUpsForSession(owner: string, workspace: string, sessionId: string): void {
    this.data.stepUps = this.data.stepUps.filter((row) => !(row.owner === owner && row.workspace === workspace && row.session === sessionId));
  }

  deleteSession(owner: string, workspace: string, sessionId: string): void {
    this.data.sessions = this.data.sessions.filter((row) => !(row.owner === owner && row.workspace === workspace && row.id === sessionId));
  }

  setEvidence(owner: string, workspace: string, sessionId: string, at: number): number {
    const row = this.data.sessions.find((item) => item.owner === owner && item.workspace === workspace && item.id === sessionId);
    if (!row) return 0;
    row.evidence_at = at;
    return 1;
  }

  evidenceAt(owner: string, workspace: string, sessionId: string): number | null {
    return this.data.sessions.find((item) => item.owner === owner && item.workspace === workspace && item.id === sessionId)?.evidence_at ?? null;
  }

  setRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): number {
    const row = this.data.sessions.find((item) => item.owner === owner && item.workspace === workspace && item.id === sessionId);
    if (!row) return 0;
    row.refresh_secret = token;
    return 1;
  }

  sessionLink(owner: string, workspace: string, sessionId: string) {
    const row = this.data.sessions.find((item) => item.owner === owner && item.workspace === workspace && item.id === sessionId);
    return row ? { refresh_secret: row.refresh_secret, parent_session: row.parent_session, active: row.active } : undefined;
  }

  latestSession(owner: string, workspace: string, principalId: string, agentId: string) {
    const rows = this.data.sessions.filter((row) => row.owner === owner && row.workspace === workspace && row.principal === principalId && row.agent === agentId);
    const latest = rows.sort((a, b) => b.rowid - a.rowid)[0];
    if (!latest) return undefined;
    const grant = this.data.grants.find((row) => row.owner === owner && row.workspace === workspace && row.session === latest.id);
    if (!grant) return undefined;
    return { id: latest.id, expires: latest.expires, grant_active: grant.active };
  }

  insertGrant(owner: string, workspace: string, row: GrantInsert): void {
    if (this.data.grants.some((item) => item.owner === owner && item.workspace === workspace && (item.id === row.id || item.session === row.session))) conflict("identity_grants");
    this.data.grants.push({
      owner, workspace, id: row.id, session: row.session, actions: row.actions, resources: row.resources, expires: row.expires,
      active: 1, assurance: row.assurance, elevated_assurance: row.elevatedAssurance ?? null, elevated_until: row.elevatedUntil ?? null, rowid: this.row(),
    });
  }

  deactivateGrant(owner: string, workspace: string, id: string): void {
    const row = this.data.grants.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    if (row) row.active = 0;
  }

  deactivateGrantsForSession(owner: string, workspace: string, sessionId: string): void {
    for (const row of this.data.grants) {
      if (row.owner === owner && row.workspace === workspace && row.session === sessionId) row.active = 0;
    }
  }

  grantSession(owner: string, workspace: string, id: string) {
    const row = this.data.grants.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    return row ? { session: row.session } : undefined;
  }

  grantById(owner: string, workspace: string, id: string): GrantAssurance | undefined {
    const row = this.data.grants.find((item) => item.owner === owner && item.workspace === workspace && item.id === id);
    return row ? { assurance: row.assurance, elevated_assurance: row.elevated_assurance, elevated_until: row.elevated_until } : undefined;
  }

  activeGrantBySession(owner: string, workspace: string, sessionId: string): GrantAssurance | undefined {
    const row = this.data.grants.find((item) => item.owner === owner && item.workspace === workspace && item.session === sessionId && item.active === 1);
    return row ? { assurance: row.assurance, elevated_assurance: row.elevated_assurance, elevated_until: row.elevated_until } : undefined;
  }

  grantAssurance(owner: string, workspace: string, sessionId: string) {
    const row = this.data.grants.find((item) => item.owner === owner && item.workspace === workspace && item.session === sessionId);
    return row ? { assurance: row.assurance } : undefined;
  }

  elevateGrant(owner: string, workspace: string, sessionId: string, assurance: string, until: number): number {
    const row = this.data.grants.find((item) => item.owner === owner && item.workspace === workspace && item.session === sessionId && item.active === 1);
    if (!row) return 0;
    row.elevated_assurance = assurance;
    row.elevated_until = until;
    return 1;
  }

  insertReplay(owner: string, workspace: string, connection: string, assertion: string, expires: number): void {
    if (this.data.replays.some((row) => row.owner === owner && row.workspace === workspace && row.connection === connection && row.assertion === assertion)) conflict("identity_replays");
    this.data.replays.push({ owner, workspace, connection, assertion, expires });
  }

  deleteExpiredReplays(owner: string, workspace: string, now: number): void {
    this.data.replays = this.data.replays.filter((row) => !(row.owner === owner && row.workspace === workspace && row.expires <= now));
  }

  upsertBinding(owner: string, workspace: string, conversation: string, session: string, agent: string, revision: number): void {
    const existing = this.data.bindings.find((row) => row.owner === owner && row.workspace === workspace && row.conversation === conversation);
    if (existing) {
      existing.session = session;
      existing.agent = agent;
      existing.revision = revision;
      return;
    }
    this.data.bindings.push({ owner, workspace, conversation, session, agent, revision });
  }

  binding(owner: string, workspace: string, conversation: string, session: string, agent: string) {
    const row = this.data.bindings.find((item) => item.owner === owner && item.workspace === workspace && item.conversation === conversation && item.session === session && item.agent === agent);
    return row ? { revision: row.revision } : undefined;
  }

  bindingFor(owner: string, workspace: string, conversation: string) {
    const row = this.data.bindings.find((item) => item.owner === owner && item.workspace === workspace && item.conversation === conversation);
    return row ? { session: row.session, agent: row.agent } : undefined;
  }

  insertAudit(owner: string, workspace: string, id: string, principal: string | null, conversation: string | null, outcome: string, reason: string, at: number): void {
    if (this.data.audits.some((row) => row.owner === owner && row.id === id)) conflict("identity_audit");
    this.data.audits.push({ owner, workspace, id, principal, conversation, outcome, reason, at, rowid: this.row() });
  }

  listAudit(owner: string, workspace: string, limit: number) {
    return this.data.audits.filter(this.in(owner, workspace))
      .sort((a, b) => b.at - a.at || b.rowid - a.rowid)
      .slice(0, limit)
      .map((row) => ({ principal: row.principal, conversation: row.conversation, outcome: row.outcome, reason: row.reason, at: row.at }));
  }

  upsertDisclosure(owner: string, workspace: string, session: string, resource: string, version: string): void {
    const existing = this.data.disclosures.find((row) => row.owner === owner && row.workspace === workspace && row.session === session && row.resource === resource);
    if (existing) existing.version = version;
    else this.data.disclosures.push({ owner, workspace, session, resource, version });
  }

  disclosures(owner: string, workspace: string, session: string) {
    return this.data.disclosures.filter((row) => row.owner === owner && row.workspace === workspace && row.session === session)
      .map((row) => ({ resource: row.resource, version: row.version }));
  }

  deleteExpiredOidc(owner: string, workspace: string, now: number): void {
    this.data.oidc = this.data.oidc.filter((row) => !(row.owner === owner && row.workspace === workspace && row.expires <= now));
  }

  insertOidc(owner: string, workspace: string, state: string, connection: string, agent: string, verifier: string, nonce: string, redirect: string, expires: number): void {
    if (this.data.oidc.some((row) => row.owner === owner && row.workspace === workspace && row.state === state)) conflict("identity_oidc_transactions");
    this.data.oidc.push({ owner, workspace, state, connection, agent, verifier, nonce, redirect, expires });
  }

  consumeOidc(owner: string, workspace: string, state: string, now: number) {
    const index = this.data.oidc.findIndex((row) => row.owner === owner && row.workspace === workspace && row.state === state && row.expires > now);
    if (index < 0) return undefined;
    const row = this.data.oidc[index]!;
    this.data.oidc.splice(index, 1);
    return { connection: row.connection, agent: row.agent, verifier: row.verifier, nonce: row.nonce, redirect: row.redirect };
  }

  deleteExpiredStepUp(owner: string, workspace: string, now: number): void {
    this.data.stepUps = this.data.stepUps.filter((row) => !(row.owner === owner && row.workspace === workspace && row.expires <= now));
  }

  insertStepUp(owner: string, workspace: string, tokenHash: string, session: string, agent: string, account: string, principal: string, expires: number): void {
    if (this.data.stepUps.some((row) => row.owner === owner && row.workspace === workspace && row.token_hash === tokenHash)) conflict("identity_step_up");
    this.data.stepUps.push({ owner, workspace, token_hash: tokenHash, session, agent, account, principal, expires, used: 0 });
  }

  stepUp(owner: string, workspace: string, tokenHash: string) {
    const row = this.data.stepUps.find((item) => item.owner === owner && item.workspace === workspace && item.token_hash === tokenHash);
    return row ? { session: row.session, agent: row.agent, account: row.account, principal: row.principal, expires: row.expires, used: row.used } : undefined;
  }

  consumeStepUp(owner: string, workspace: string, tokenHash: string): number {
    const row = this.data.stepUps.find((item) => item.owner === owner && item.workspace === workspace && item.token_hash === tokenHash && item.used === 0);
    if (!row) return 0;
    row.used = 1;
    return 1;
  }

  resolve(owner: string, workspace: string, sessionId: string, agentId: string, now: number): ResolveRecord | undefined {
    const session = this.data.sessions.find((row) => row.owner === owner && row.workspace === workspace && row.id === sessionId && row.agent === agentId && row.active === 1 && row.expires > now);
    if (!session) return undefined;
    const principal = this.data.principals.find((row) => row.owner === owner && row.workspace === workspace && row.id === session.principal && row.active === 1 && row.revision === session.principal_revision);
    if (!principal) return undefined;
    const connection = this.data.connections.find((row) => row.owner === owner && row.workspace === workspace && row.id === principal.connection && row.active === 1);
    if (!connection) return undefined;
    const grant = this.data.grants.find((row) => row.owner === owner && row.workspace === workspace && row.session === session.id && row.active === 1 && row.expires > now);
    if (!grant) return undefined;
    return {
      id: principal.id, connection: principal.connection, subject: principal.subject, account: principal.account,
      mapping_source: principal.mapping_source, permission: principal.permission, revision: principal.revision,
      session_expires: session.expires, grant_id: grant.id, actions: grant.actions, resources: grant.resources, grant_expires: grant.expires,
    };
  }

  servicePrincipals(owner: string, workspace: string) {
    return this.data.principals.filter((row) => row.owner === owner && row.workspace === workspace && row.active === 1 && row.subject.startsWith("service:")).flatMap((principal) => {
      const connection = this.data.connections.find((row) => row.owner === owner && row.workspace === workspace && row.id === principal.connection && row.active === 1);
      return connection ? [{ connection: principal.connection, subject: principal.subject, permission: principal.permission, config: connection.config }] : [];
    });
  }

  protection(owner: string, workspace: string, sessionId: string) {
    const session = this.data.sessions.find((row) => row.owner === owner && row.workspace === workspace && row.id === sessionId);
    if (!session) return undefined;
    const principal = this.data.principals.find((row) => row.owner === owner && row.workspace === workspace && row.id === session.principal);
    if (!principal) return undefined;
    const connection = this.data.connections.find((row) => row.owner === owner && row.workspace === workspace && row.id === principal.connection);
    if (!connection) return undefined;
    return { evidenceAt: session.evidence_at, connectionId: connection.id, config: connection.config };
  }
}

/** In-memory identity rows. Eval consumer sessions use this instead of a `:memory:` SQLite file. */
export class MemoryIdentityStore extends IdentityStoreBase {
  constructor(now: () => number = Date.now) {
    const listeners = new IdentityListeners();
    super(new IdentityStoreLogic(new MemoryIdentityTables(), now, listeners), listeners);
  }
}
