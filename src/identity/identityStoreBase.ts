import type { OwnerScope } from "../owner/ownerScope.js";
import type { IdentityTables } from "./identityTables.js";
import { IdentityListeners, IdentityReadRules, IdentityRules } from "./storeOps.js";
import type { IdentityStorePort } from "./storePort.js";

export function assertClaimed(workspaceId: string, claim: (workspaceId: string) => boolean): void {
  if (!workspaceId.trim()) throw new Error("An explicit Workspace is required");
  if (!claim(workspaceId)) throw refusedWorkspace();
}

function refusedWorkspace(): Error { return new Error("Identity database belongs to another Workspace"); }

/**
 * The port over any `IdentityTables`. Each method runs its rule inside one `read` or one `transaction`, so a rule
 * never has to open one. Listeners fire after the commit, never for a change that was rolled back.
 */
export class IdentityStoreBase implements IdentityStorePort {
  private readonly listeners = new IdentityListeners();
  private readonly inProgress = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;

  constructor(
    private readonly tables: IdentityTables,
    private readonly now: () => number,
  ) {}

  private async claim(owner: OwnerScope, workspaceId: string): Promise<void> {
    if (!workspaceId.trim()) throw new Error("An explicit Workspace is required");
    if (!await this.tables.claimWorkspace(owner.id, workspaceId)) throw refusedWorkspace();
  }

  private read<T>(owner: OwnerScope, workspaceId: string, fn: (rules: IdentityReadRules) => Promise<T>): Promise<T> {
    return this.track(async () => {
      await this.claim(owner, workspaceId);
      return await this.tables.read(owner.id, workspaceId, (rows) => fn(new IdentityReadRules(rows, this.now)));
    });
  }

  private write<T>(owner: OwnerScope, workspaceId: string, fn: (rules: IdentityRules) => Promise<T>): Promise<T> {
    return this.track(async () => {
      await this.claim(owner, workspaceId);
      return await this.tables.transaction(owner.id, workspaceId, (rows) => fn(new IdentityRules(rows, this.now)));
    });
  }

  private async track<T>(call: () => Promise<T>): Promise<T> {
    const result = call();
    this.inProgress.add(result);
    try {
      return await result;
    } finally {
      this.inProgress.delete(result);
    }
  }

  private async change<T>(owner: OwnerScope, workspaceId: string, fn: (rules: IdentityRules) => Promise<T>): Promise<T> {
    const result = await this.write(owner, workspaceId, fn);
    this.listeners.fire(owner.id, workspaceId);
    return result;
  }

  registerHandoff(owner: OwnerScope, workspaceId: string, connection: Parameters<IdentityStorePort["registerHandoff"]>[2]): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.registerHandoff(owner.id, workspaceId, connection));
  }
  connection(owner: OwnerScope, workspaceId: string, id: string) {
    return this.read(owner, workspaceId, (rules) => rules.connection(owner.id, workspaceId, id));
  }
  registerOidc(owner: OwnerScope, workspaceId: string, input: Parameters<IdentityStorePort["registerOidc"]>[2], clientSecret: string, allowLoopback = false): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.registerOidc(owner.id, workspaceId, input, clientSecret, allowLoopback));
  }
  oidcConnection(owner: OwnerScope, workspaceId: string, id: string) {
    return this.read(owner, workspaceId, (rules) => rules.oidcConnection(owner.id, workspaceId, id));
  }
  oidcSetup(owner: OwnerScope, workspaceId: string, id: string) {
    return this.read(owner, workspaceId, (rules) => rules.oidcSetup(owner.id, workspaceId, id));
  }
  oidcClientSecret(owner: OwnerScope, workspaceId: string, id: string) {
    return this.read(owner, workspaceId, (rules) => rules.oidcClientSecret(owner.id, workspaceId, id));
  }
  markOidcValidated(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.markOidcValidated(owner.id, workspaceId, id));
  }
  activateOidc(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.activateOidc(owner.id, workspaceId, id));
  }
  beginOidc(owner: OwnerScope, workspaceId: string, state: string, connectionId: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.beginOidc(owner.id, workspaceId, state, connectionId, agentId, verifier, nonce, redirect, expiresAt));
  }
  consumeOidc(owner: OwnerScope, workspaceId: string, state: string) {
    return this.write(owner, workspaceId, (rules) => rules.consumeOidc(owner.id, workspaceId, state));
  }
  assign(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string, accountId: string, mappingSource: string, permission: Parameters<IdentityStorePort["assign"]>[6], expectedRevision?: number) {
    return this.change(owner, workspaceId, (rules) => rules.assign(owner.id, workspaceId, connectionId, subject, accountId, mappingSource, permission, expectedRevision));
  }
  admit(owner: OwnerScope, workspaceId: string, connection: Parameters<IdentityStorePort["admit"]>[2], subject: string, assertionId: string, expiresAt: number) {
    return this.write(owner, workspaceId, (rules) => rules.admit(owner.id, workspaceId, connection, subject, assertionId, expiresAt));
  }
  establishSession(owner: OwnerScope, workspaceId: string, connectionId: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: Parameters<IdentityStorePort["establishSession"]>[7]) {
    return this.write(owner, workspaceId, (rules) => rules.establishSession(owner.id, workspaceId, connectionId, agentId, subject, assertionId, expiresAt, assurance));
  }
  authenticate(owner: OwnerScope, workspaceId: string, token: string, agentId: string) {
    return this.read(owner, workspaceId, (rules) => rules.authenticate(owner.id, workspaceId, token, agentId));
  }
  resolve(owner: OwnerScope, workspaceId: string, sessionId: string, agentId: string) {
    return this.read(owner, workspaceId, (rules) => rules.resolve(owner.id, workspaceId, sessionId, agentId));
  }
  bind(owner: OwnerScope, workspaceId: string, conversation: string, sessionId: string, agentId: string, revision: number): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.bind(owner.id, workspaceId, conversation, sessionId, agentId, revision));
  }
  conversation(owner: OwnerScope, workspaceId: string, conversation: string, sessionId: string, agentId: string, revision?: number) {
    return this.read(owner, workspaceId, (rules) => rules.conversation(owner.id, workspaceId, conversation, sessionId, agentId, revision));
  }
  revoke(owner: OwnerScope, workspaceId: string, kind: Parameters<IdentityStorePort["revoke"]>[2], id: string): Promise<void> {
    return this.change(owner, workspaceId, (rules) => rules.revoke(owner.id, workspaceId, kind, id));
  }
  onChange(owner: OwnerScope, workspaceId: string, listener: () => void): Promise<() => void> {
    return this.track(async () => {
      await this.claim(owner, workspaceId);
      return this.listeners.subscribe(owner.id, workspaceId, listener);
    });
  }
  recordDisclosure(owner: OwnerScope, workspaceId: string, sessionId: string, resource: string, version: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.recordDisclosure(owner.id, workspaceId, sessionId, resource, version));
  }
  disclosures(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.read(owner, workspaceId, (rules) => rules.disclosures(owner.id, workspaceId, sessionId));
  }
  audit(owner: OwnerScope, workspaceId: string, principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.audit(owner.id, workspaceId, principal, conversation, outcome, reason));
  }
  currentTime(owner: OwnerScope, workspaceId: string): Promise<number> {
    return this.track(async () => {
      await this.claim(owner, workspaceId);
      return this.now();
    });
  }
  listConnections(owner: OwnerScope, workspaceId: string) {
    return this.read(owner, workspaceId, (rules) => rules.listConnections(owner.id, workspaceId));
  }
  listAssignments(owner: OwnerScope, workspaceId: string) {
    return this.read(owner, workspaceId, (rules) => rules.listAssignments(owner.id, workspaceId));
  }
  listAudit(owner: OwnerScope, workspaceId: string, limit: number) {
    return this.read(owner, workspaceId, (rules) => rules.listAudit(owner.id, workspaceId, limit));
  }
  disableConnection(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.disableConnection(owner.id, workspaceId, id));
  }
  rotateOidcSecret(owner: OwnerScope, workspaceId: string, id: string, clientSecret: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.rotateOidcSecret(owner.id, workspaceId, id, clientSecret));
  }
  markOidcTested(owner: OwnerScope, workspaceId: string, id: string): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.markOidcTested(owner.id, workspaceId, id));
  }
  oidcTested(owner: OwnerScope, workspaceId: string, id: string) {
    return this.read(owner, workspaceId, (rules) => rules.oidcTested(owner.id, workspaceId, id));
  }
  setFreshnessMs(owner: OwnerScope, workspaceId: string, id: string, freshnessMs: number): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.setFreshnessMs(owner.id, workspaceId, id, freshnessMs));
  }
  setRevocationSource(owner: OwnerScope, workspaceId: string, connectionId: string, url: string | null): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.setRevocationSource(owner.id, workspaceId, connectionId, url));
  }
  registerChannel(owner: OwnerScope, workspaceId: string, input: Parameters<IdentityStorePort["registerChannel"]>[2]): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.registerChannel(owner.id, workspaceId, input));
  }
  findChannelConnection(owner: OwnerScope, workspaceId: string, agentId: string, channelConnectionId: string, provider: string) {
    return this.read(owner, workspaceId, (rules) => rules.findChannelConnection(owner.id, workspaceId, agentId, channelConnectionId, provider));
  }
  principalState(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string) {
    return this.read(owner, workspaceId, (rules) => rules.principalState(owner.id, workspaceId, connectionId, subject));
  }
  upsertLookupPrincipal(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string, accountId: string) {
    return this.write(owner, workspaceId, (rules) => rules.upsertLookupPrincipal(owner.id, workspaceId, connectionId, subject, accountId));
  }
  latestChannelSession(owner: OwnerScope, workspaceId: string, principalId: string, agentId: string) {
    return this.read(owner, workspaceId, (rules) => rules.latestChannelSession(owner.id, workspaceId, principalId, agentId));
  }
  bindingFor(owner: OwnerScope, workspaceId: string, conversation: string) {
    return this.read(owner, workspaceId, (rules) => rules.bindingFor(owner.id, workspaceId, conversation));
  }
  openChannelSession(owner: OwnerScope, workspaceId: string, connectionId: string, agentId: string, subject: string, expiresAt: number, assurance: Parameters<IdentityStorePort["openChannelSession"]>[6]) {
    return this.write(owner, workspaceId, (rules) => rules.openChannelSession(owner.id, workspaceId, connectionId, agentId, subject, expiresAt, assurance));
  }
  registerService(owner: OwnerScope, workspaceId: string, id: string, accountId: string, permission: Parameters<IdentityStorePort["registerService"]>[4]): Promise<void> {
    return this.change(owner, workspaceId, (rules) => rules.registerService(owner.id, workspaceId, id, accountId, permission));
  }
  openServiceAuthority(owner: OwnerScope, workspaceId: string, agentId: string) {
    return this.write(owner, workspaceId, (rules) => rules.openServiceAuthority(owner.id, workspaceId, agentId));
  }
  narrowAuthority(owner: OwnerScope, workspaceId: string, parent: Parameters<IdentityStorePort["narrowAuthority"]>[2], childAgentId: string, narrowing: Parameters<IdentityStorePort["narrowAuthority"]>[4]) {
    return this.write(owner, workspaceId, (rules) => rules.narrowAuthority(owner.id, workspaceId, parent, childAgentId, narrowing));
  }
  touchEvidence(owner: OwnerScope, workspaceId: string, sessionId: string, at: number): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.touchEvidence(owner.id, workspaceId, sessionId, at));
  }
  evidenceAt(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.read(owner, workspaceId, (rules) => rules.evidenceAt(owner.id, workspaceId, sessionId));
  }
  saveRefreshSecret(owner: OwnerScope, workspaceId: string, sessionId: string, token: string | null): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.saveRefreshSecret(owner.id, workspaceId, sessionId, token));
  }
  refreshSecret(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.read(owner, workspaceId, (rules) => rules.refreshSecret(owner.id, workspaceId, sessionId));
  }
  refreshMaterial(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.read(owner, workspaceId, (rules) => rules.refreshMaterial(owner.id, workspaceId, sessionId));
  }
  sessionAssurance(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.read(owner, workspaceId, (rules) => rules.sessionAssurance(owner.id, workspaceId, sessionId));
  }
  insertStepUp(owner: OwnerScope, workspaceId: string, input: Parameters<IdentityStorePort["insertStepUp"]>[2]): Promise<void> {
    return this.write(owner, workspaceId, (rules) => rules.insertStepUp(owner.id, workspaceId, input));
  }
  peekStepUp(owner: OwnerScope, workspaceId: string, token: string) {
    return this.read(owner, workspaceId, (rules) => rules.peekStepUp(owner.id, workspaceId, token));
  }
  consumeStepUp(owner: OwnerScope, workspaceId: string, token: string) {
    return this.write(owner, workspaceId, (rules) => rules.consumeStepUp(owner.id, workspaceId, token));
  }
  async elevateChannelSession(owner: OwnerScope, workspaceId: string, sessionId: string, assurance: Parameters<IdentityStorePort["elevateChannelSession"]>[3], until: number): Promise<void> {
    const elevated = await this.write(owner, workspaceId, (rules) => rules.elevateChannelSession(owner.id, workspaceId, sessionId, assurance, until));
    if (elevated) this.listeners.fire(owner.id, workspaceId);
  }
  sessionProtection(owner: OwnerScope, workspaceId: string, sessionId: string) {
    return this.read(owner, workspaceId, (rules) => rules.sessionProtection(owner.id, workspaceId, sessionId));
  }
  close(): Promise<void> {
    return this.closing ??= this.drainAndClose();
  }

  private async drainAndClose(): Promise<void> {
    while (this.inProgress.size > 0) await Promise.allSettled(this.inProgress);
    await this.tables.close();
  }
}

/**
 * An identity store over the caller's tables. It holds every access rule, so the tables only keep rows. `onChange`
 * listeners hear only the changes made through this store object, after they commit.
 */
export function createIdentityStore(tables: IdentityTables, now: () => number = Date.now): IdentityStorePort {
  return new IdentityStoreBase(tables, now);
}
