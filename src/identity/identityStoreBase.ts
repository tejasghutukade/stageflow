import type { OwnerScope } from "../owner/ownerScope.js";
import type { IdentityStoreLogic, IdentityListeners } from "./storeOps.js";
import type { IdentityStorePort } from "./storePort.js";

/** Shared port methods. Work runs before the returned promise settles, and failures throw. */
export class IdentityStoreBase implements IdentityStorePort {
  constructor(
    protected readonly logic: IdentityStoreLogic,
    protected readonly listeners: IdentityListeners,
  ) {}

  claimWorkspace(owner: OwnerScope, workspaceId: string): void {
    this.logic.claim(owner.id, workspaceId);
  }

  subscribe(owner: OwnerScope, workspaceId: string, listener: () => void): () => void {
    this.logic.claim(owner.id, workspaceId);
    return this.listeners.subscribe(owner.id, workspaceId, listener);
  }

  /** Runs the same rules as the port, before returning. For callers whose signature is still synchronous. */
  sync<T>(owner: OwnerScope, workspaceId: string, fn: (logic: IdentityStoreLogic, ownerId: string) => T): T {
    this.logic.claim(owner.id, workspaceId);
    return fn(this.logic, owner.id);
  }

  private call<T>(owner: OwnerScope, workspaceId: string, fn: () => T): Promise<T> {
    this.logic.claim(owner.id, workspaceId);
    return Promise.resolve(fn());
  }

  registerHandoff(owner: OwnerScope, workspaceId: string, connection: Parameters<IdentityStorePort["registerHandoff"]>[2]): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.registerHandoff(owner.id, workspaceId, connection));
  }
  connection(owner: OwnerScope, workspaceId: string, id: string) {
    return this.call(owner, workspaceId, () => this.logic.connection(owner.id, workspaceId, id));
  }
  registerOidc(owner: OwnerScope, workspaceId: string, input: Parameters<IdentityStorePort["registerOidc"]>[2], clientSecret: string, allowLoopback = false): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.registerOidc(owner.id, workspaceId, input, clientSecret, allowLoopback));
  }
  oidcConnection(owner: OwnerScope, workspaceId: string, id: string) {
    return this.call(owner, workspaceId, () => this.logic.oidcConnection(owner.id, workspaceId, id));
  }
  oidcSetup(owner: OwnerScope, workspaceId: string, id: string) {
    return this.call(owner, workspaceId, () => this.logic.oidcSetup(owner.id, workspaceId, id));
  }
  oidcClientSecret(owner: OwnerScope, workspaceId: string, id: string) {
    return this.call(owner, workspaceId, () => this.logic.oidcClientSecret(owner.id, workspaceId, id));
  }
  markOidcValidated(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.markOidcValidated(owner.id, workspaceId, id));
  }
  activateOidc(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.activateOidc(owner.id, workspaceId, id));
  }
  beginOidc(owner: OwnerScope, workspaceId: string, state: string, connectionId: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.beginOidc(owner.id, workspaceId, state, connectionId, agentId, verifier, nonce, redirect, expiresAt));
  }
  consumeOidc(owner: OwnerScope, workspaceId: string, state: string) {
    return this.call(owner, workspaceId, () => this.logic.consumeOidc(owner.id, workspaceId, state));
  }
  assign(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string, accountId: string, mappingSource: string, permission: Parameters<IdentityStorePort["assign"]>[6], expectedRevision?: number) {
    return this.call(owner, workspaceId, () => this.logic.assign(owner.id, workspaceId, connectionId, subject, accountId, mappingSource, permission, expectedRevision));
  }
  admit(owner: OwnerScope, workspaceId: string, connection: Parameters<IdentityStorePort["admit"]>[2], subject: string, assertionId: string, expiresAt: number) {
    return this.call(owner, workspaceId, () => this.logic.admit(owner.id, workspaceId, connection, subject, assertionId, expiresAt));
  }
  establishSession(owner: OwnerScope, workspaceId: string, connectionId: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: Parameters<IdentityStorePort["establishSession"]>[7]) {
    return this.call(owner, workspaceId, () => this.logic.establishSession(owner.id, workspaceId, connectionId, agentId, subject, assertionId, expiresAt, assurance));
  }
  authenticate(owner: OwnerScope, workspaceId: string, token: string, agentId: string) {
    return this.call(owner, workspaceId, () => this.logic.authenticate(owner.id, workspaceId, token, agentId));
  }
  resolve(owner: OwnerScope, workspaceId: string, sessionId: string, agentId: string) {
    return this.call(owner, workspaceId, () => this.logic.resolve(owner.id, workspaceId, sessionId, agentId));
  }
  bind(owner: OwnerScope, workspaceId: string, conversation: string, sessionId: string, agentId: string, revision: number): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.bind(owner.id, workspaceId, conversation, sessionId, agentId, revision));
  }
  conversation(owner: OwnerScope, workspaceId: string, conversation: string, sessionId: string, agentId: string, revision?: number) {
    return this.call(owner, workspaceId, () => this.logic.conversation(owner.id, workspaceId, conversation, sessionId, agentId, revision));
  }
  revoke(owner: OwnerScope, workspaceId: string, kind: Parameters<IdentityStorePort["revoke"]>[2], id: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.revoke(owner.id, workspaceId, kind, id));
  }
  onChange(owner: OwnerScope, workspaceId: string, listener: () => void): Promise<() => void> {
    return this.call(owner, workspaceId, () => this.listeners.subscribe(owner.id, workspaceId, listener));
  }
  recordDisclosure(owner: OwnerScope, workspaceId: string, sessionId: string, resource: string, version: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.recordDisclosure(owner.id, workspaceId, sessionId, resource, version));
  }
  disclosures(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.call(owner, workspaceId, () => this.logic.disclosures(owner.id, workspaceId, sessionId));
  }
  audit(owner: OwnerScope, workspaceId: string, principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.audit(owner.id, workspaceId, principal, conversation, outcome, reason));
  }
  currentTime(owner: OwnerScope, workspaceId: string) {
    return this.call(owner, workspaceId, () => this.logic.currentTime());
  }
  listConnections(owner: OwnerScope, workspaceId: string) {
    return this.call(owner, workspaceId, () => this.logic.listConnections(owner.id, workspaceId));
  }
  listAssignments(owner: OwnerScope, workspaceId: string) {
    return this.call(owner, workspaceId, () => this.logic.listAssignments(owner.id, workspaceId));
  }
  listAudit(owner: OwnerScope, workspaceId: string, limit: number) {
    return this.call(owner, workspaceId, () => this.logic.listAudit(owner.id, workspaceId, limit));
  }
  disableConnection(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.disableConnection(owner.id, workspaceId, id));
  }
  rotateOidcSecret(owner: OwnerScope, workspaceId: string, id: string, clientSecret: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.rotateOidcSecret(owner.id, workspaceId, id, clientSecret));
  }
  markOidcTested(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.markOidcTested(owner.id, workspaceId, id));
  }
  oidcTested(owner: OwnerScope, workspaceId: string, id: string) {
    return this.call(owner, workspaceId, () => this.logic.oidcTested(owner.id, workspaceId, id));
  }
  setFreshnessMs(owner: OwnerScope, workspaceId: string, id: string, freshnessMs: number): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.setFreshnessMs(owner.id, workspaceId, id, freshnessMs));
  }
  setRevocationSource(owner: OwnerScope, workspaceId: string, connectionId: string, url: string | null): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.setRevocationSource(owner.id, workspaceId, connectionId, url));
  }
  registerChannel(owner: OwnerScope, workspaceId: string, input: Parameters<IdentityStorePort["registerChannel"]>[2]): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.registerChannel(owner.id, workspaceId, input));
  }
  findChannelConnection(owner: OwnerScope, workspaceId: string, agentId: string, channelConnectionId: string, provider: string) {
    return this.call(owner, workspaceId, () => this.logic.findChannelConnection(owner.id, workspaceId, agentId, channelConnectionId, provider));
  }
  principalState(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string) {
    return this.call(owner, workspaceId, () => this.logic.principalState(owner.id, workspaceId, connectionId, subject));
  }
  upsertLookupPrincipal(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string, accountId: string) {
    return this.call(owner, workspaceId, () => this.logic.upsertLookupPrincipal(owner.id, workspaceId, connectionId, subject, accountId));
  }
  latestChannelSession(owner: OwnerScope, workspaceId: string, principalId: string, agentId: string) {
    return this.call(owner, workspaceId, () => this.logic.latestChannelSession(owner.id, workspaceId, principalId, agentId));
  }
  bindingFor(owner: OwnerScope, workspaceId: string, conversation: string) {
    return this.call(owner, workspaceId, () => this.logic.bindingFor(owner.id, workspaceId, conversation));
  }
  openChannelSession(owner: OwnerScope, workspaceId: string, connectionId: string, agentId: string, subject: string, expiresAt: number, assurance: Parameters<IdentityStorePort["openChannelSession"]>[6]) {
    return this.call(owner, workspaceId, () => this.logic.openChannelSession(owner.id, workspaceId, connectionId, agentId, subject, expiresAt, assurance));
  }
  registerService(owner: OwnerScope, workspaceId: string, id: string, accountId: string, permission: Parameters<IdentityStorePort["registerService"]>[4]): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.registerService(owner.id, workspaceId, id, accountId, permission));
  }
  openServiceAuthority(owner: OwnerScope, workspaceId: string, agentId: string) {
    return this.call(owner, workspaceId, () => this.logic.openServiceAuthority(owner.id, workspaceId, agentId));
  }
  narrowAuthority(owner: OwnerScope, workspaceId: string, parent: Parameters<IdentityStorePort["narrowAuthority"]>[2], childAgentId: string, narrowing: Parameters<IdentityStorePort["narrowAuthority"]>[4]) {
    return this.call(owner, workspaceId, () => this.logic.narrowAuthority(owner.id, workspaceId, parent, childAgentId, narrowing));
  }
  touchEvidence(owner: OwnerScope, workspaceId: string, sessionId: string, at: number): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.touchEvidence(owner.id, workspaceId, sessionId, at));
  }
  evidenceAt(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.call(owner, workspaceId, () => this.logic.evidenceAt(owner.id, workspaceId, sessionId));
  }
  saveRefreshSecret(owner: OwnerScope, workspaceId: string, sessionId: string, token: string | null): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.saveRefreshSecret(owner.id, workspaceId, sessionId, token));
  }
  refreshSecret(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.call(owner, workspaceId, () => this.logic.refreshSecret(owner.id, workspaceId, sessionId));
  }
  refreshMaterial(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.call(owner, workspaceId, () => this.logic.refreshMaterial(owner.id, workspaceId, sessionId));
  }
  sessionAssurance(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.call(owner, workspaceId, () => this.logic.sessionAssurance(owner.id, workspaceId, sessionId));
  }
  insertStepUp(owner: OwnerScope, workspaceId: string, input: Parameters<IdentityStorePort["insertStepUp"]>[2]): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.insertStepUp(owner.id, workspaceId, input));
  }
  peekStepUp(owner: OwnerScope, workspaceId: string, token: string) {
    return this.call(owner, workspaceId, () => this.logic.peekStepUp(owner.id, workspaceId, token));
  }
  consumeStepUp(owner: OwnerScope, workspaceId: string, token: string) {
    return this.call(owner, workspaceId, () => this.logic.consumeStepUp(owner.id, workspaceId, token));
  }
  elevateChannelSession(owner: OwnerScope, workspaceId: string, sessionId: string, assurance: Parameters<IdentityStorePort["elevateChannelSession"]>[3], until: number): Promise<void> {
    return this.call(owner, workspaceId, () => this.logic.elevateChannelSession(owner.id, workspaceId, sessionId, assurance, until));
  }
  sessionProtection(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.call(owner, workspaceId, () => this.logic.sessionProtection(owner.id, workspaceId, sessionId));
  }
  close(): Promise<void> {
    this.release();
    return Promise.resolve();
  }
  protected release(): void {}
}
