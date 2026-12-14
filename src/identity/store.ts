import { LOCAL_OWNER } from "../owner/ownerScope.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { SqliteIdentityStore } from "../runstore/sqlite/identityStore.js";
import type { IdentityAccess, IdentityStorePort } from "./storePort.js";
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

export type { IdentityAccess } from "./storePort.js";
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

/**
 * @deprecated Use {@link IdentityStorePort}. This builds the SQLite implementation and binds
 * `LOCAL_OWNER` and the workspace passed to the constructor. Every method returns a Promise.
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

  registerHandoff(connection: HandoffConnection): Promise<void> {
    return this.port.registerHandoff(this.owner, this.workspaceId, connection);
  }
  connection(id: string): Promise<HandoffConnection> {
    return this.port.connection(this.owner, this.workspaceId, id);
  }
  registerOidc(input: Omit<OidcConnection, "status" | "subjectClaim"> & { freshnessMs?: number }, clientSecret: string, allowLoopback = false): Promise<void> {
    return this.port.registerOidc(this.owner, this.workspaceId, input, clientSecret, allowLoopback);
  }
  oidcConnection(id: string): Promise<OidcConnection> {
    return this.port.oidcConnection(this.owner, this.workspaceId, id);
  }
  oidcSetup(id: string): Promise<OidcConnection> {
    return this.port.oidcSetup(this.owner, this.workspaceId, id);
  }
  oidcClientSecret(id: string): Promise<string> {
    return this.port.oidcClientSecret(this.owner, this.workspaceId, id);
  }
  markOidcValidated(id: string): Promise<void> {
    return this.port.markOidcValidated(this.owner, this.workspaceId, id);
  }
  activateOidc(id: string): Promise<void> {
    return this.port.activateOidc(this.owner, this.workspaceId, id);
  }
  beginOidc(state: string, connectionId: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): Promise<void> {
    return this.port.beginOidc(this.owner, this.workspaceId, state, connectionId, agentId, verifier, nonce, redirect, expiresAt);
  }
  consumeOidc(state: string) {
    return this.port.consumeOidc(this.owner, this.workspaceId, state);
  }
  assign(connectionId: string, subject: string, accountId: string, mappingSource: string, permission: ConsumerPermission, expectedRevision?: number) {
    return this.port.assign(this.owner, this.workspaceId, connectionId, subject, accountId, mappingSource, permission, expectedRevision);
  }
  admit(connection: HandoffConnection, subject: string, assertionId: string, expiresAt: number) {
    return this.port.admit(this.owner, this.workspaceId, connection, subject, assertionId, expiresAt);
  }
  establishSession(connectionId: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: ChannelAssurance) {
    return this.port.establishSession(this.owner, this.workspaceId, connectionId, agentId, subject, assertionId, expiresAt, assurance);
  }
  authenticate(token: string, agentId: string) {
    return this.port.authenticate(this.owner, this.workspaceId, token, agentId);
  }
  resolve(sessionId: string, agentId: string) {
    return this.port.resolve(this.owner, this.workspaceId, sessionId, agentId);
  }
  bind(conversation: string, sessionId: string, agentId: string, revision: number): Promise<void> {
    return this.port.bind(this.owner, this.workspaceId, conversation, sessionId, agentId, revision);
  }
  conversation(conversation: string, sessionId: string, agentId: string, revision?: number) {
    return this.port.conversation(this.owner, this.workspaceId, conversation, sessionId, agentId, revision);
  }
  revoke(kind: "session" | "principal" | "connection" | "grant", id: string): Promise<void> {
    return this.port.revoke(this.owner, this.workspaceId, kind, id);
  }
  onChange(listener: () => void): Promise<() => void> {
    return this.port.onChange(this.owner, this.workspaceId, listener);
  }
  recordDisclosure(sessionId: string, resource: string, version: string): Promise<void> {
    return this.port.recordDisclosure(this.owner, this.workspaceId, sessionId, resource, version);
  }
  disclosures(sessionId: string) {
    return this.port.disclosures(this.owner, this.workspaceId, sessionId);
  }
  audit(principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): Promise<void> {
    return this.port.audit(this.owner, this.workspaceId, principal, conversation, outcome, reason);
  }
  currentTime() {
    return this.port.currentTime(this.owner, this.workspaceId);
  }
  listConnections() {
    return this.port.listConnections(this.owner, this.workspaceId);
  }
  listAssignments() {
    return this.port.listAssignments(this.owner, this.workspaceId);
  }
  listAudit(limit: number) {
    return this.port.listAudit(this.owner, this.workspaceId, limit);
  }
  disableConnection(id: string): Promise<void> {
    return this.port.disableConnection(this.owner, this.workspaceId, id);
  }
  rotateOidcSecret(id: string, clientSecret: string): Promise<void> {
    return this.port.rotateOidcSecret(this.owner, this.workspaceId, id, clientSecret);
  }
  markOidcTested(id: string): Promise<void> {
    return this.port.markOidcTested(this.owner, this.workspaceId, id);
  }
  oidcTested(id: string) {
    return this.port.oidcTested(this.owner, this.workspaceId, id);
  }
  setFreshnessMs(id: string, freshnessMs: number): Promise<void> {
    return this.port.setFreshnessMs(this.owner, this.workspaceId, id, freshnessMs);
  }
  setRevocationSource(connectionId: string, url: string | null): Promise<void> {
    return this.port.setRevocationSource(this.owner, this.workspaceId, connectionId, url);
  }
  registerChannel(input: Omit<ChannelConnectionRecord, "active" | "assurance"> & { assurance?: ChannelAssurance }): Promise<void> {
    return this.port.registerChannel(this.owner, this.workspaceId, input);
  }
  findChannelConnection(agentId: string, channelConnectionId: string, provider: string) {
    return this.port.findChannelConnection(this.owner, this.workspaceId, agentId, channelConnectionId, provider);
  }
  principalState(connectionId: string, subject: string) {
    return this.port.principalState(this.owner, this.workspaceId, connectionId, subject);
  }
  upsertLookupPrincipal(connectionId: string, subject: string, accountId: string) {
    return this.port.upsertLookupPrincipal(this.owner, this.workspaceId, connectionId, subject, accountId);
  }
  latestChannelSession(principalId: string, agentId: string) {
    return this.port.latestChannelSession(this.owner, this.workspaceId, principalId, agentId);
  }
  bindingFor(conversation: string) {
    return this.port.bindingFor(this.owner, this.workspaceId, conversation);
  }
  openChannelSession(connectionId: string, agentId: string, subject: string, expiresAt: number, assurance: ChannelAssurance) {
    return this.port.openChannelSession(this.owner, this.workspaceId, connectionId, agentId, subject, expiresAt, assurance);
  }
  registerService(id: string, accountId: string, permission: ConsumerPermission): Promise<void> {
    return this.port.registerService(this.owner, this.workspaceId, id, accountId, permission);
  }
  openServiceAuthority(agentId: string) {
    return this.port.openServiceAuthority(this.owner, this.workspaceId, agentId);
  }
  narrowAuthority(parent: ConsumerAuthority, childAgentId: string, narrowing: { actions?: string[]; resources?: string[] | null; expiresAt?: number }) {
    return this.port.narrowAuthority(this.owner, this.workspaceId, parent, childAgentId, narrowing);
  }
  touchEvidence(sessionId: string, at: number): Promise<void> {
    return this.port.touchEvidence(this.owner, this.workspaceId, sessionId, at);
  }
  evidenceAt(sessionId: string) {
    return this.port.evidenceAt(this.owner, this.workspaceId, sessionId);
  }
  saveRefreshSecret(sessionId: string, token: string | null): Promise<void> {
    return this.port.saveRefreshSecret(this.owner, this.workspaceId, sessionId, token);
  }
  refreshSecret(sessionId: string) {
    return this.port.refreshSecret(this.owner, this.workspaceId, sessionId);
  }
  refreshMaterial(sessionId: string) {
    return this.port.refreshMaterial(this.owner, this.workspaceId, sessionId);
  }
  sessionAssurance(sessionId: string) {
    return this.port.sessionAssurance(this.owner, this.workspaceId, sessionId);
  }
  insertStepUp(input: { token: string; channelSessionId: string; agentId: string; accountId: string; principalId: string; expiresAt: number }): Promise<void> {
    return this.port.insertStepUp(this.owner, this.workspaceId, input);
  }
  peekStepUp(token: string) {
    return this.port.peekStepUp(this.owner, this.workspaceId, token);
  }
  consumeStepUp(token: string) {
    return this.port.consumeStepUp(this.owner, this.workspaceId, token);
  }
  elevateChannelSession(sessionId: string, assurance: SessionAssurance, until: number): Promise<void> {
    return this.port.elevateChannelSession(this.owner, this.workspaceId, sessionId, assurance, until);
  }
  sessionProtection(sessionId: string): Promise<SessionProtection> {
    return this.port.sessionProtection(this.owner, this.workspaceId, sessionId);
  }
  close(): Promise<void> {
    return this.port.close();
  }

  /** @deprecated Use `close()`, which is async now. */
  closeAsync(): Promise<void> {
    return this.close();
  }
}

export function memoryIdentityAccess(store: import("./memoryStore.js").MemoryIdentityStore, workspaceId: string, owner: OwnerScope = LOCAL_OWNER): IdentityAccess {
  return { port: store, owner, workspaceId };
}
