export type ConnectionRecord = { id: string; config: string; secret: string | null; active: number };

export type PrincipalRecord = {
  id: string;
  connection: string;
  subject: string;
  account: string;
  mapping_source: string;
  permission: string;
  revision: number;
  active: number;
};

export type ResolveRecord = {
  id: string;
  connection: string;
  subject: string;
  account: string;
  mapping_source: string;
  permission: string;
  revision: number;
  session_expires: number;
  grant_id: string;
  actions: string;
  resources: string | null;
  grant_expires: number;
};

export type GrantAssurance = { assurance: string | null; elevated_assurance: string | null; elevated_until: number | null };

export type SessionInsert = {
  id: string;
  principal: string;
  agent: string;
  expires: number;
  principalRevision: number;
  evidenceAt: number | null;
  parentSession?: string | null;
};

export type GrantInsert = {
  id: string;
  session: string;
  actions: string;
  resources: string | null;
  expires: number;
  assurance: string | null;
  elevatedAssurance?: string | null;
  elevatedUntil?: number | null;
};

/**
 * The rows an identity store keeps. Both implementations speak this, so the rules live once.
 * `transaction` is the implementation's atomic boundary. Callers of the port never see it.
 */
export interface IdentityTables {
  distinctWorkspaceIds(): string[];
  insertWorkspace(owner: string, workspaceId: string): void;
  insertConnection(owner: string, workspace: string, id: string, config: string, secret: string | null, active: number): void;
  getConnection(owner: string, workspace: string, id: string): ConnectionRecord | undefined;
  listConnections(owner: string, workspace: string): Array<{ id: string; config: string; active: number }>;
  updateConnection(owner: string, workspace: string, id: string, config: string, active: number): void;
  updateConnectionSecret(owner: string, workspace: string, id: string, secret: string): void;
  deactivateConnection(owner: string, workspace: string, id: string): void;
  getPrincipalBySubject(owner: string, workspace: string, connection: string, subject: string): PrincipalRecord | undefined;
  upsertPrincipal(owner: string, workspace: string, id: string, connection: string, subject: string, account: string, mappingSource: string, permission: string): void;
  updateLookupAccount(owner: string, workspace: string, id: string, account: string): void;
  listPrincipals(owner: string, workspace: string): PrincipalRecord[];
  deactivatePrincipal(owner: string, workspace: string, id: string): void;
  insertSession(owner: string, workspace: string, row: SessionInsert): void;
  deactivateSession(owner: string, workspace: string, id: string): void;
  activeChildSessionIds(owner: string, workspace: string, parentId: string): string[];
  expiredSessionIds(owner: string, workspace: string, now: number): string[];
  deleteBindingsForSession(owner: string, workspace: string, sessionId: string): void;
  deleteDisclosuresForSession(owner: string, workspace: string, sessionId: string): void;
  deleteGrantsForSession(owner: string, workspace: string, sessionId: string): void;
  deleteStepUpsForSession(owner: string, workspace: string, sessionId: string): void;
  deleteSession(owner: string, workspace: string, sessionId: string): void;
  setEvidence(owner: string, workspace: string, sessionId: string, at: number): number;
  evidenceAt(owner: string, workspace: string, sessionId: string): number | null;
  setRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): number;
  sessionLink(owner: string, workspace: string, sessionId: string): { refresh_secret: string | null; parent_session: string | null; active: number } | undefined;
  latestSession(owner: string, workspace: string, principalId: string, agentId: string): { id: string; expires: number; grant_active: number } | undefined;
  insertGrant(owner: string, workspace: string, row: GrantInsert): void;
  deactivateGrant(owner: string, workspace: string, id: string): void;
  deactivateGrantsForSession(owner: string, workspace: string, sessionId: string): void;
  grantSession(owner: string, workspace: string, id: string): { session: string } | undefined;
  grantById(owner: string, workspace: string, id: string): GrantAssurance | undefined;
  activeGrantBySession(owner: string, workspace: string, sessionId: string): GrantAssurance | undefined;
  grantAssurance(owner: string, workspace: string, sessionId: string): { assurance: string | null } | undefined;
  elevateGrant(owner: string, workspace: string, sessionId: string, assurance: string, until: number): number;
  insertReplay(owner: string, workspace: string, connection: string, assertion: string, expires: number): void;
  deleteExpiredReplays(owner: string, workspace: string, now: number): void;
  upsertBinding(owner: string, workspace: string, conversation: string, session: string, agent: string, revision: number): void;
  binding(owner: string, workspace: string, conversation: string, session: string, agent: string): { revision: number } | undefined;
  bindingFor(owner: string, workspace: string, conversation: string): { session: string; agent: string } | undefined;
  insertAudit(owner: string, workspace: string, id: string, principal: string | null, conversation: string | null, outcome: string, reason: string, at: number): void;
  listAudit(owner: string, workspace: string, limit: number): Array<{ principal: string | null; conversation: string | null; outcome: string; reason: string; at: number }>;
  upsertDisclosure(owner: string, workspace: string, session: string, resource: string, version: string): void;
  disclosures(owner: string, workspace: string, session: string): Array<{ resource: string; version: string }>;
  deleteExpiredOidc(owner: string, workspace: string, now: number): void;
  insertOidc(owner: string, workspace: string, state: string, connection: string, agent: string, verifier: string, nonce: string, redirect: string, expires: number): void;
  consumeOidc(owner: string, workspace: string, state: string, now: number): { connection: string; agent: string; verifier: string; nonce: string; redirect: string } | undefined;
  deleteExpiredStepUp(owner: string, workspace: string, now: number): void;
  insertStepUp(owner: string, workspace: string, tokenHash: string, session: string, agent: string, account: string, principal: string, expires: number): void;
  stepUp(owner: string, workspace: string, tokenHash: string): { session: string; agent: string; account: string; principal: string; expires: number; used: number } | undefined;
  consumeStepUp(owner: string, workspace: string, tokenHash: string): number;
  resolve(owner: string, workspace: string, sessionId: string, agentId: string, now: number): ResolveRecord | undefined;
  servicePrincipals(owner: string, workspace: string): Array<{ connection: string; subject: string; permission: string; config: string }>;
  protection(owner: string, workspace: string, sessionId: string): { evidenceAt: number | null; connectionId: string; config: string } | undefined;
  transaction<T>(fn: () => T): T;
}
