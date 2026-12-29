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

export type PrincipalUpsert = { id: string; connection: string; subject: string; account: string; mappingSource: string; permission: string };

export type ReplayInsert = { connection: string; assertion: string; expires: number };

export type BindingUpsert = { conversation: string; session: string; agent: string; revision: number };

export type AuditInsert = { id: string; principal: string | null; conversation: string | null; outcome: string; reason: string; at: number };

export type DisclosureUpsert = { session: string; resource: string; version: string };

export type OidcInsert = { state: string; connection: string; agent: string; verifier: string; nonce: string; redirect: string; expires: number };

export type StepUpInsert = { tokenHash: string; session: string; agent: string; account: string; principal: string; expires: number };

/** Row lookups. Every row belongs to one owner and workspace; a call never answers with another's rows. */
export interface IdentityRowReads {
  getConnection(owner: string, workspace: string, id: string): Promise<ConnectionRecord | undefined>;
  listConnections(owner: string, workspace: string): Promise<Array<{ id: string; config: string; active: number }>>;
  getPrincipalBySubject(owner: string, workspace: string, connection: string, subject: string): Promise<PrincipalRecord | undefined>;
  listPrincipals(owner: string, workspace: string): Promise<PrincipalRecord[]>;
  activeChildSessionIds(owner: string, workspace: string, parentId: string): Promise<string[]>;
  expiredSessionIds(owner: string, workspace: string, now: number): Promise<string[]>;
  evidenceAt(owner: string, workspace: string, sessionId: string): Promise<number | null>;
  sessionLink(owner: string, workspace: string, sessionId: string): Promise<{ refresh_secret: string | null; parent_session: string | null; active: number } | undefined>;
  /** The session inserted last (not the one that expires last), with its grant. */
  latestSession(owner: string, workspace: string, principalId: string, agentId: string): Promise<{ id: string; expires: number; grant_active: number } | undefined>;
  grantSession(owner: string, workspace: string, id: string): Promise<{ session: string } | undefined>;
  grantById(owner: string, workspace: string, id: string): Promise<GrantAssurance | undefined>;
  activeGrantBySession(owner: string, workspace: string, sessionId: string): Promise<GrantAssurance | undefined>;
  grantAssurance(owner: string, workspace: string, sessionId: string): Promise<{ assurance: string | null } | undefined>;
  binding(owner: string, workspace: string, conversation: string, session: string, agent: string): Promise<{ revision: number } | undefined>;
  bindingFor(owner: string, workspace: string, conversation: string): Promise<{ session: string; agent: string } | undefined>;
  /** Newest first; rows with the same `at` in reverse insertion order. */
  listAudit(owner: string, workspace: string, limit: number): Promise<Array<{ principal: string | null; conversation: string | null; outcome: string; reason: string; at: number }>>;
  disclosures(owner: string, workspace: string, session: string): Promise<Array<{ resource: string; version: string }>>;
  stepUp(owner: string, workspace: string, tokenHash: string): Promise<{ session: string; agent: string; account: string; principal: string; expires: number; used: number } | undefined>;
  /**
   * The session with its principal, connection and grant. Answers `undefined` unless all four are active, the session
   * and grant expire after `now`, and the session's `principalRevision` is still the principal's `revision`.
   */
  resolve(owner: string, workspace: string, sessionId: string, agentId: string, now: number): Promise<ResolveRecord | undefined>;
  /** Active principals whose subject starts with `service:`, on an active connection. */
  servicePrincipals(owner: string, workspace: string): Promise<Array<{ connection: string; subject: string; permission: string; config: string }>>;
  /** Found whether or not the session, principal or connection is still active. */
  protection(owner: string, workspace: string, sessionId: string): Promise<{ evidenceAt: number | null; connectionId: string; config: string } | undefined>;
}

/**
 * Row lookups and writes. Rows only: a store makes no access decision, the rules do.
 *
 * Within an owner and workspace these are unique: a connection's `id`; a principal's `id`, and its `connection` with
 * `subject`; a session's `id`; a grant's `id`, and its `session`; a replay's `connection` with `assertion`; a binding's
 * `conversation`; an audit row's `id`; a disclosure's `session` with `resource`; an OIDC `state`; a step-up `tokenHash`.
 * An `insert` that would repeat one rejects, except `insertReplay`. An `update`, `deactivate` or `delete` that finds
 * no row does nothing. The rules delete a session's dependent rows before the session, so foreign keys are safe.
 */
export interface IdentityRows extends IdentityRowReads {
  insertConnection(owner: string, workspace: string, row: ConnectionRecord): Promise<void>;
  updateConnection(owner: string, workspace: string, id: string, config: string, active: number): Promise<void>;
  updateConnectionSecret(owner: string, workspace: string, id: string, secret: string): Promise<void>;
  deactivateConnection(owner: string, workspace: string, id: string): Promise<void>;
  /**
   * Inserts revision 1. When the connection already has the subject: keeps its id, replaces its account, mapping source
   * and permission with the ones given, adds 1 to `revision` and sets `active` to 1.
   */
  upsertPrincipal(owner: string, workspace: string, row: PrincipalUpsert): Promise<void>;
  /** Only an active principal: sets the account, `mapping_source` to `lookup`, and adds 1 to `revision`. */
  updateLookupAccount(owner: string, workspace: string, id: string, account: string): Promise<void>;
  deactivatePrincipal(owner: string, workspace: string, id: string): Promise<void>;
  insertSession(owner: string, workspace: string, row: SessionInsert): Promise<void>;
  deactivateSession(owner: string, workspace: string, id: string): Promise<void>;
  deleteBindingsForSession(owner: string, workspace: string, sessionId: string): Promise<void>;
  deleteDisclosuresForSession(owner: string, workspace: string, sessionId: string): Promise<void>;
  deleteGrantsForSession(owner: string, workspace: string, sessionId: string): Promise<void>;
  deleteStepUpsForSession(owner: string, workspace: string, sessionId: string): Promise<void>;
  deleteSession(owner: string, workspace: string, sessionId: string): Promise<void>;
  setEvidence(owner: string, workspace: string, sessionId: string, at: number): Promise<number>;
  setRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): Promise<number>;
  insertGrant(owner: string, workspace: string, row: GrantInsert): Promise<void>;
  deactivateGrant(owner: string, workspace: string, id: string): Promise<void>;
  deactivateGrantsForSession(owner: string, workspace: string, sessionId: string): Promise<void>;
  /** Only an active grant. Like `setEvidence` and `setRefreshSecret`, answers how many rows changed. */
  elevateGrant(owner: string, workspace: string, sessionId: string, assurance: string, until: number): Promise<number>;
  /** Records an assertion as used. Answers `false`, without failing the transaction, when it is already recorded. */
  insertReplay(owner: string, workspace: string, row: ReplayInsert): Promise<boolean>;
  deleteExpiredReplays(owner: string, workspace: string, now: number): Promise<void>;
  upsertBinding(owner: string, workspace: string, row: BindingUpsert): Promise<void>;
  insertAudit(owner: string, workspace: string, row: AuditInsert): Promise<void>;
  upsertDisclosure(owner: string, workspace: string, row: DisclosureUpsert): Promise<void>;
  deleteExpiredOidc(owner: string, workspace: string, now: number): Promise<void>;
  insertOidc(owner: string, workspace: string, row: OidcInsert): Promise<void>;
  /** Removes an unexpired state and answers its row. A state already removed, or expired, answers `undefined`. */
  consumeOidc(owner: string, workspace: string, state: string, now: number): Promise<{ connection: string; agent: string; verifier: string; nonce: string; redirect: string } | undefined>;
  deleteExpiredStepUp(owner: string, workspace: string, now: number): Promise<void>;
  insertStepUp(owner: string, workspace: string, row: StepUpInsert): Promise<void>;
  /** Marks an unused token used. Answers how many rows changed: 1, or 0 when it was already used. */
  consumeStepUp(owner: string, workspace: string, tokenHash: string): Promise<number>;
}

/**
 * What a store supplies to `createIdentityStore`: the rows, and how to read and change them atomically.
 * The access rules run on top and are the same for every store.
 *
 * Every store call is one `read` or one `transaction`, after one `claimWorkspace`. The rules read rows, decide, and
 * then write, so they are only correct when the store keeps these promises:
 *
 * - **Transactions of one owner and workspace run as if one at a time, in the order they commit.** Each one sees
 *   everything committed before it. `bind` reads the session that `revoke` writes, and `revoke` looks for the child
 *   sessions that `narrowAuthority` inserts, so read committed or snapshot isolation alone is not enough. Nor is
 *   serializable isolation in every database: some let a `bind` commit after a `revoke` that finished first, as if
 *   it had come before. Take one exclusive lock per owner and workspace, held until the commit, before calling `fn`.
 *   `fn` must then read what the last holder committed, not a snapshot taken while waiting for the lock.
 * - **All or nothing.** When `fn` rejects, or the commit fails, no write is kept and the promise rejects. When the
 *   promise resolves, the writes are committed.
 * - **No other call gets in.** Work outside `fn` never runs inside its transaction, even on a shared connection.
 * - **Reads are current.** `read` and `transaction` see every transaction that had resolved before they started.
 *
 * `fn` touches nothing but the rows it is given, so a store may roll back and call it again. It uses them only until
 * its promise settles, and it never starts another `read` or `transaction`.
 */
export interface IdentityTables {
  /**
   * Records that the owner uses the workspace, and answers whether this store may hold it. `false` fails the call and
   * writes nothing. Called before every operation, on its own, so it must be atomic, cheap and repeatable.
   * Which workspaces to accept is the store's choice: one per database, one per owner, or any number.
   */
  claimWorkspace(owner: string, workspaceId: string): Promise<boolean>;
  /** Runs `fn` over one committed state: a transaction that finishes meanwhile is seen in full or not at all. */
  read<T>(owner: string, workspace: string, fn: (rows: IdentityRowReads) => Promise<T>): Promise<T>;
  transaction<T>(owner: string, workspace: string, fn: (rows: IdentityRows) => Promise<T>): Promise<T>;
  /** Releases what the store holds. Called at most once, when no other call is running. */
  close(): Promise<void>;
}
