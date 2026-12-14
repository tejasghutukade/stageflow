import { LOCAL_OWNER } from "../owner/ownerScope.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { SqliteIdentityStore } from "../runstore/sqlite/identityStore.js";
import type { IdentityStoreLogic } from "./storeOps.js";
import type { IdentityStorePort } from "./storePort.js";
import type { ChannelAssurance, ConsumerAuthority, ConsumerPermission } from "./types.js";
import type {
  ChannelConnectionRecord,
  ConsumerAssignmentView,
  ConsumerAuditView,
  ConsumerConnectionView,
  HandoffConnection,
  OidcConnection,
  SessionProtection,
} from "./storeModel.js";
import type { SessionAssurance } from "./assurance.js";

export type {
  ChannelConnectionRecord,
  ConsumerAssignmentView,
  ConsumerAuditView,
  ConsumerConnectionView,
  HandoffConnection,
  OidcConnection,
  OidcSigningAlgorithm,
  SessionProtection,
} from "./storeModel.js";
export { DEFAULT_OIDC_FRESHNESS_MS } from "./storeModel.js";

/** The port plus the owner and workspace bound into every call. */
export type IdentityAccess = {
  readonly port: IdentityStorePort;
  readonly owner: OwnerScope;
  readonly workspaceId: string;
  sync<T>(fn: (logic: IdentityStoreLogic, ownerId: string) => T): T;
  subscribe(listener: () => void): () => void;
};

/**
 * @deprecated Use {@link IdentityStorePort}. This builds the SQLite implementation and binds
 * `LOCAL_OWNER` and the workspace passed to the constructor. Its methods stay synchronous.
 */
export class ConsumerIdentityStore implements IdentityAccess {
  readonly owner = LOCAL_OWNER;
  readonly port: IdentityStorePort;
  private readonly sqlite: SqliteIdentityStore;

  constructor(filename: string, readonly workspaceId: string, now: () => number = Date.now) {
    if (!workspaceId.trim()) throw new Error("An explicit Workspace is required");
    this.sqlite = new SqliteIdentityStore(filename, now);
    try {
      this.sqlite.claimWorkspace(this.owner, workspaceId);
    } catch (error) {
      this.sqlite.closeSync();
      throw error;
    }
    this.port = this.sqlite;
  }

  sync<T>(fn: (logic: IdentityStoreLogic, ownerId: string) => T): T {
    return this.sqlite.sync(this.owner, this.workspaceId, fn);
  }

  subscribe(listener: () => void): () => void {
    return this.sqlite.subscribe(this.owner, this.workspaceId, listener);
  }

  registerHandoff(connection: HandoffConnection): void {
    return this.sync((logic, owner) => logic.registerHandoff(owner, this.workspaceId, connection));
  }
  connection(id: string): HandoffConnection {
    return this.sync((logic, owner) => logic.connection(owner, this.workspaceId, id));
  }
  registerOidc(input: Omit<OidcConnection, "status" | "subjectClaim"> & { freshnessMs?: number }, clientSecret: string, allowLoopback = false): void {
    return this.sync((logic, owner) => logic.registerOidc(owner, this.workspaceId, input, clientSecret, allowLoopback));
  }
  oidcConnection(id: string): OidcConnection {
    return this.sync((logic, owner) => logic.oidcConnection(owner, this.workspaceId, id));
  }
  oidcSetup(id: string): OidcConnection {
    return this.sync((logic, owner) => logic.oidcSetup(owner, this.workspaceId, id));
  }
  oidcClientSecret(id: string): string {
    return this.sync((logic, owner) => logic.oidcClientSecret(owner, this.workspaceId, id));
  }
  markOidcValidated(id: string): void {
    return this.sync((logic, owner) => logic.markOidcValidated(owner, this.workspaceId, id));
  }
  activateOidc(id: string): void {
    return this.sync((logic, owner) => logic.activateOidc(owner, this.workspaceId, id));
  }
  beginOidc(state: string, connectionId: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): void {
    return this.sync((logic, owner) => logic.beginOidc(owner, this.workspaceId, state, connectionId, agentId, verifier, nonce, redirect, expiresAt));
  }
  consumeOidc(state: string) {
    return this.sync((logic, owner) => logic.consumeOidc(owner, this.workspaceId, state));
  }
  assign(connectionId: string, subject: string, accountId: string, mappingSource: string, permission: ConsumerPermission, expectedRevision?: number) {
    return this.sync((logic, owner) => logic.assign(owner, this.workspaceId, connectionId, subject, accountId, mappingSource, permission, expectedRevision));
  }
  admit(connection: HandoffConnection, subject: string, assertionId: string, expiresAt: number) {
    return this.sync((logic, owner) => logic.admit(owner, this.workspaceId, connection, subject, assertionId, expiresAt));
  }
  establishSession(connectionId: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: ChannelAssurance) {
    return this.sync((logic, owner) => logic.establishSession(owner, this.workspaceId, connectionId, agentId, subject, assertionId, expiresAt, assurance));
  }
  authenticate(token: string, agentId: string) {
    return this.sync((logic, owner) => logic.authenticate(owner, this.workspaceId, token, agentId));
  }
  resolve(sessionId: string, agentId: string) {
    return this.sync((logic, owner) => logic.resolve(owner, this.workspaceId, sessionId, agentId));
  }
  bind(conversation: string, sessionId: string, agentId: string, revision: number): void {
    return this.sync((logic, owner) => logic.bind(owner, this.workspaceId, conversation, sessionId, agentId, revision));
  }
  conversation(conversation: string, sessionId: string, agentId: string, revision?: number) {
    return this.sync((logic, owner) => logic.conversation(owner, this.workspaceId, conversation, sessionId, agentId, revision));
  }
  revoke(kind: "session" | "principal" | "connection" | "grant", id: string): void {
    return this.sync((logic, owner) => logic.revoke(owner, this.workspaceId, kind, id));
  }
  onChange(listener: () => void): () => void {
    return this.subscribe(listener);
  }
  recordDisclosure(sessionId: string, resource: string, version: string): void {
    return this.sync((logic, owner) => logic.recordDisclosure(owner, this.workspaceId, sessionId, resource, version));
  }
  disclosures(sessionId: string) {
    return this.sync((logic, owner) => logic.disclosures(owner, this.workspaceId, sessionId));
  }
  audit(principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): void {
    return this.sync((logic, owner) => logic.audit(owner, this.workspaceId, principal, conversation, outcome, reason));
  }
  currentTime() {
    return this.sync((logic) => logic.currentTime());
  }
  listConnections() {
    return this.sync((logic, owner) => logic.listConnections(owner, this.workspaceId));
  }
  listAssignments() {
    return this.sync((logic, owner) => logic.listAssignments(owner, this.workspaceId));
  }
  listAudit(limit: number) {
    return this.sync((logic, owner) => logic.listAudit(owner, this.workspaceId, limit));
  }
  disableConnection(id: string): void {
    return this.sync((logic, owner) => logic.disableConnection(owner, this.workspaceId, id));
  }
  rotateOidcSecret(id: string, clientSecret: string): void {
    return this.sync((logic, owner) => logic.rotateOidcSecret(owner, this.workspaceId, id, clientSecret));
  }
  markOidcTested(id: string): void {
    return this.sync((logic, owner) => logic.markOidcTested(owner, this.workspaceId, id));
  }
  oidcTested(id: string) {
    return this.sync((logic, owner) => logic.oidcTested(owner, this.workspaceId, id));
  }
  setFreshnessMs(id: string, freshnessMs: number): void {
    return this.sync((logic, owner) => logic.setFreshnessMs(owner, this.workspaceId, id, freshnessMs));
  }
  setRevocationSource(connectionId: string, url: string | null): void {
    return this.sync((logic, owner) => logic.setRevocationSource(owner, this.workspaceId, connectionId, url));
  }
  registerChannel(input: Omit<ChannelConnectionRecord, "active" | "assurance"> & { assurance?: ChannelAssurance }): void {
    return this.sync((logic, owner) => logic.registerChannel(owner, this.workspaceId, input));
  }
  findChannelConnection(agentId: string, channelConnectionId: string, provider: string) {
    return this.sync((logic, owner) => logic.findChannelConnection(owner, this.workspaceId, agentId, channelConnectionId, provider));
  }
  principalState(connectionId: string, subject: string) {
    return this.sync((logic, owner) => logic.principalState(owner, this.workspaceId, connectionId, subject));
  }
  upsertLookupPrincipal(connectionId: string, subject: string, accountId: string) {
    return this.sync((logic, owner) => logic.upsertLookupPrincipal(owner, this.workspaceId, connectionId, subject, accountId));
  }
  latestChannelSession(principalId: string, agentId: string) {
    return this.sync((logic, owner) => logic.latestChannelSession(owner, this.workspaceId, principalId, agentId));
  }
  bindingFor(conversation: string) {
    return this.sync((logic, owner) => logic.bindingFor(owner, this.workspaceId, conversation));
  }
  openChannelSession(connectionId: string, agentId: string, subject: string, expiresAt: number, assurance: ChannelAssurance) {
    return this.sync((logic, owner) => logic.openChannelSession(owner, this.workspaceId, connectionId, agentId, subject, expiresAt, assurance));
  }
  registerService(id: string, accountId: string, permission: ConsumerPermission): void {
    return this.sync((logic, owner) => logic.registerService(owner, this.workspaceId, id, accountId, permission));
  }
  openServiceAuthority(agentId: string) {
    return this.sync((logic, owner) => logic.openServiceAuthority(owner, this.workspaceId, agentId));
  }
  narrowAuthority(parent: ConsumerAuthority, childAgentId: string, narrowing: { actions?: string[]; resources?: string[] | null; expiresAt?: number }) {
    return this.sync((logic, owner) => logic.narrowAuthority(owner, this.workspaceId, parent, childAgentId, narrowing));
  }
  touchEvidence(sessionId: string, at: number): void {
    return this.sync((logic, owner) => logic.touchEvidence(owner, this.workspaceId, sessionId, at));
  }
  evidenceAt(sessionId: string) {
    return this.sync((logic, owner) => logic.evidenceAt(owner, this.workspaceId, sessionId));
  }
  saveRefreshSecret(sessionId: string, token: string | null): void {
    return this.sync((logic, owner) => logic.saveRefreshSecret(owner, this.workspaceId, sessionId, token));
  }
  refreshSecret(sessionId: string) {
    return this.sync((logic, owner) => logic.refreshSecret(owner, this.workspaceId, sessionId));
  }
  refreshMaterial(sessionId: string) {
    return this.sync((logic, owner) => logic.refreshMaterial(owner, this.workspaceId, sessionId));
  }
  sessionAssurance(sessionId: string) {
    return this.sync((logic, owner) => logic.sessionAssurance(owner, this.workspaceId, sessionId));
  }
  insertStepUp(input: { token: string; channelSessionId: string; agentId: string; accountId: string; principalId: string; expiresAt: number }): void {
    return this.sync((logic, owner) => logic.insertStepUp(owner, this.workspaceId, input));
  }
  peekStepUp(token: string) {
    return this.sync((logic, owner) => logic.peekStepUp(owner, this.workspaceId, token));
  }
  consumeStepUp(token: string) {
    return this.sync((logic, owner) => logic.consumeStepUp(owner, this.workspaceId, token));
  }
  elevateChannelSession(sessionId: string, assurance: SessionAssurance, until: number): void {
    return this.sync((logic, owner) => logic.elevateChannelSession(owner, this.workspaceId, sessionId, assurance, until));
  }
  sessionProtection(sessionId: string): SessionProtection {
    return this.sync((logic, owner) => logic.sessionProtection(owner, this.workspaceId, sessionId));
  }
  close(): void {
    this.sqlite.closeSync();
  }
  closeAsync(): Promise<void> {
    return this.port.close();
  }
}

export function memoryIdentityAccess(store: import("./memoryStore.js").MemoryIdentityStore, workspaceId: string, owner: OwnerScope = LOCAL_OWNER): IdentityAccess {
  return {
    port: store,
    owner,
    workspaceId,
    sync: (fn) => store.sync(owner, workspaceId, fn),
    subscribe: (listener) => store.subscribe(owner, workspaceId, listener),
  };
}
