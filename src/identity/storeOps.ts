import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SessionAssurance } from "./assurance.js";
import type { IdentityTables, ResolveRecord } from "./identityTables.js";
import { isLoopbackHostname, trustedIssuer } from "./http.js";
import {
  CHANNEL_PROVIDERS,
  connectionId,
  connectionView,
  DEFAULT_OIDC_FRESHNESS_MS,
  permissionSchema,
  publicOidc,
  readChannel,
  SERVICE_SESSION_MS,
  validClientSecret,
  validFreshness,
  type ChannelConnectionRecord,
  type ConsumerAssignmentView,
  type ConsumerAuditView,
  type ConsumerConnectionView,
  type HandoffConnection,
  type OidcConnection,
  type OidcStored,
  type SessionProtection,
} from "./storeModel.js";
import { ConsumerAccessError, type ChannelAssurance, type ConsumerAuthority, type ConsumerPermission, type ConsumerPrincipal } from "./types.js";

export class IdentityListeners {
  private readonly listeners = new Map<string, Set<() => void>>();

  subscribe(owner: string, workspace: string, listener: () => void): () => void {
    const key = `${owner}\0${workspace}`;
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => set!.delete(listener);
  }

  fire(owner: string, workspace: string): void {
    for (const listener of this.listeners.get(`${owner}\0${workspace}`) ?? []) listener();
  }
}

/** The rules that used to live on `ConsumerIdentityStore`, over either table implementation. */
export class IdentityStoreLogic {
  constructor(
    private readonly tables: IdentityTables,
    private readonly now: () => number,
    private readonly listeners: IdentityListeners,
  ) {}

  claim(owner: string, workspaceId: string): void {
    if (!workspaceId.trim()) throw new Error("An explicit Workspace is required");
    const ids = this.tables.distinctWorkspaceIds();
    if (ids.some((id) => id !== workspaceId)) throw new Error("Identity database belongs to another Workspace");
    this.tables.insertWorkspace(owner, workspaceId);
  }

  registerHandoff(owner: string, workspace: string, connection: HandoffConnection): void {
    if (!connection.id || !connection.issuer || !connection.agentId || !connection.audience || !connection.algorithms.length
      || connection.algorithms.some((algorithm) => !["RS256", "ES256", "EdDSA"].includes(algorithm))
      || !connection.publicJwks.keys.length || connection.publicJwks.keys.some((key) => key.d !== undefined || key.k !== undefined)) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    this.tables.insertConnection(owner, workspace, connection.id, JSON.stringify(connection), null, 1);
    this.audit(owner, workspace, null, null, "allow", "connection_registered");
  }

  connection(owner: string, workspace: string, id: string): HandoffConnection {
    const config = this.connectionConfig(owner, workspace, id, true);
    if (config.kind === "oidc" || config.kind === "service" || config.kind === "channel") throw new ConsumerAccessError("identity.verification_required");
    return config as HandoffConnection;
  }

  registerOidc(owner: string, workspace: string, input: Omit<OidcConnection, "status" | "subjectClaim"> & { freshnessMs?: number }, clientSecret: string, allowLoopback = false): void {
    const id = connectionId(input.id);
    let issuer: URL;
    let redirect: URL;
    try {
      issuer = trustedIssuer(input.issuer, allowLoopback);
      redirect = new URL(input.redirectUri);
    } catch {
      throw new ConsumerAccessError("identity.setup_required");
    }
    if (redirect.username || redirect.password || redirect.search || redirect.hash
      || !redirect.pathname.endsWith("/oidc/callback")
      || (redirect.protocol !== "https:" && !(allowLoopback && redirect.protocol === "http:" && isLoopbackHostname(redirect.hostname)))
      || !/^[A-Za-z0-9._-]{1,128}$/.test(input.clientId) || !input.agentId
      || !input.algorithms.length || input.algorithms.some((algorithm) => !["RS256", "ES256", "EdDSA"].includes(algorithm))
      || clientSecret.length < 16 || clientSecret.length > 512 || /[\r\n]/.test(clientSecret)
      || (input.freshnessMs !== undefined && !validFreshness(input.freshnessMs))) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    const config: OidcStored = {
      kind: "oidc", id, issuer: issuer.origin, clientId: input.clientId, agentId: input.agentId,
      redirectUri: redirect.origin + redirect.pathname, algorithms: input.algorithms, subjectClaim: "sub", status: "draft",
      ...(input.freshnessMs !== undefined ? { freshnessMs: input.freshnessMs } : {}),
    };
    this.tables.insertConnection(owner, workspace, id, JSON.stringify(config), clientSecret, 0);
    this.audit(owner, workspace, null, null, "allow", "oidc_registered");
  }

  oidcConnection(owner: string, workspace: string, id: string): OidcConnection {
    const row = this.tables.getConnection(owner, workspace, id);
    const config = this.readStoredOidc(owner, workspace, id);
    if (!row || row.active !== 1 || config.status !== "active") throw new ConsumerAccessError("identity.setup_required");
    return publicOidc(config);
  }

  oidcSetup(owner: string, workspace: string, id: string): OidcConnection {
    return publicOidc(this.readStoredOidc(owner, workspace, id));
  }

  oidcClientSecret(owner: string, workspace: string, id: string): string {
    const row = this.tables.getConnection(owner, workspace, id);
    if (!row?.secret) throw new ConsumerAccessError("identity.setup_required");
    return row.secret;
  }

  markOidcValidated(owner: string, workspace: string, id: string): void {
    const config = this.readStoredOidc(owner, workspace, id);
    if (config.status !== "draft" && config.status !== "validated") throw new ConsumerAccessError("identity.setup_required");
    this.writeOidc(owner, workspace, { ...config, status: "validated" }, 0);
  }

  activateOidc(owner: string, workspace: string, id: string): void {
    const config = this.readStoredOidc(owner, workspace, id);
    if (config.status !== "validated") throw new ConsumerAccessError("identity.setup_required");
    this.writeOidc(owner, workspace, { ...config, status: "active" }, 1);
    this.audit(owner, workspace, null, null, "allow", "oidc_activated");
  }

  beginOidc(owner: string, workspace: string, state: string, connectionIdValue: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): void {
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(state) || !/^[A-Za-z0-9_-]{16,256}$/.test(verifier) || !/^[A-Za-z0-9_-]{16,256}$/.test(nonce)) {
      throw new ConsumerAccessError("identity.verification_required");
    }
    this.oidcConnection(owner, workspace, connectionIdValue);
    this.tables.deleteExpiredOidc(owner, workspace, this.now());
    this.tables.insertOidc(owner, workspace, state, connectionIdValue, agentId, verifier, nonce, redirect, expiresAt);
  }

  consumeOidc(owner: string, workspace: string, state: string): { connectionId: string; agentId: string; verifier: string; nonce: string; redirect: string } {
    const row = this.tables.consumeOidc(owner, workspace, state, this.now());
    if (!row) throw new ConsumerAccessError("identity.verification_required");
    return { connectionId: row.connection, agentId: row.agent, verifier: row.verifier, nonce: row.nonce, redirect: row.redirect };
  }

  assign(owner: string, workspace: string, connectionIdValue: string, subject: string, accountId: string, mappingSource: string, permission: ConsumerPermission, expectedRevision?: number): string {
    this.connectionConfig(owner, workspace, connectionIdValue, false);
    const parsed = permissionSchema.parse(permission);
    if (!subject || !accountId || !mappingSource || (parsed.scope === "selected" && !parsed.resources?.length)) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    const id = this.tables.transaction(() => {
      const existing = this.tables.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
      if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) throw new ConsumerAccessError("identity.conflict");
      const principalId = existing?.id ?? randomUUID();
      this.tables.upsertPrincipal(owner, workspace, principalId, connectionIdValue, subject, accountId, mappingSource, JSON.stringify(parsed));
      this.audit(owner, workspace, principalId, null, "allow", "permission_assigned");
      return principalId;
    });
    this.listeners.fire(owner, workspace);
    return id;
  }

  admit(owner: string, workspace: string, connection: HandoffConnection, subject: string, assertionId: string, expiresAt: number): string {
    return this.tables.transaction(() => {
      const current = this.connection(owner, workspace, connection.id);
      if (JSON.stringify(current) !== JSON.stringify(connection)) throw new ConsumerAccessError("identity.verification_required");
      return this.establishSession(owner, workspace, connection.id, connection.agentId, subject, assertionId, expiresAt);
    });
  }

  establishSession(owner: string, workspace: string, connectionIdValue: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: ChannelAssurance): string {
    return this.tables.transaction(() => {
      const connection = this.tables.getConnection(owner, workspace, connectionIdValue);
      if (!connection || connection.active !== 1) throw new ConsumerAccessError("identity.verification_required");
      const principal = this.tables.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
      if (!principal || principal.active !== 1 || expiresAt <= this.now()) throw new ConsumerAccessError("identity.verification_required");
      const permission = permissionSchema.parse(JSON.parse(principal.permission));
      if (!permission.agents.includes(agentId) || !permission.actions.includes("conversation:use")) throw new ConsumerAccessError("identity.not_available");
      this.purgeExpiredSessions(owner, workspace);
      this.tables.deleteExpiredReplays(owner, workspace, this.now());
      this.tables.insertReplay(owner, workspace, connectionIdValue, assertionId, expiresAt);
      const token = randomBytes(32).toString("base64url");
      const id = digest(token);
      this.tables.insertSession(owner, workspace, {
        id, principal: principal.id, agent: agentId, expires: expiresAt, principalRevision: principal.revision, evidenceAt: this.now(),
      });
      this.tables.insertGrant(owner, workspace, {
        id: randomUUID(), session: id, actions: JSON.stringify(permission.actions),
        resources: permission.resources ? JSON.stringify(permission.resources) : null, expires: expiresAt, assurance: assurance ?? null,
      });
      this.audit(owner, workspace, principal.id, null, "allow", "admitted");
      return token;
    });
  }

  authenticate(owner: string, workspace: string, token: string, agentId: string): ConsumerAuthority {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ConsumerAccessError("identity.verification_required");
    const authority = this.resolve(owner, workspace, digest(token), agentId);
    if (authority.principal.subject.startsWith("service:")) throw new ConsumerAccessError("identity.verification_required");
    const kind = this.connectionConfig(owner, workspace, authority.principal.connectionId, false).kind;
    if (kind === "channel") throw new ConsumerAccessError("identity.verification_required");
    return authority;
  }

  resolve(owner: string, workspace: string, sessionId: string, agentId: string): ConsumerAuthority {
    const row = this.tables.resolve(owner, workspace, sessionId, agentId, this.now());
    if (!row) throw new ConsumerAccessError("identity.verification_required");
    return this.authorityFrom(workspace, sessionId, agentId, row);
  }

  bind(owner: string, workspace: string, conversation: string, sessionId: string, agentId: string, revision: number): void {
    this.resolve(owner, workspace, sessionId, agentId);
    this.tables.upsertBinding(owner, workspace, conversation, sessionId, agentId, revision);
  }

  conversation(owner: string, workspace: string, conversation: string, sessionId: string, agentId: string, revision?: number): ConsumerAuthority {
    const row = this.tables.binding(owner, workspace, conversation, sessionId, agentId);
    if (!row || (revision !== undefined && row.revision !== revision)) throw new ConsumerAccessError("identity.not_available");
    return this.resolve(owner, workspace, sessionId, agentId);
  }

  revoke(owner: string, workspace: string, kind: "session" | "principal" | "connection" | "grant", id: string): void {
    this.tables.transaction(() => {
      if (kind === "session") this.tables.deactivateSession(owner, workspace, id);
      else if (kind === "principal") this.tables.deactivatePrincipal(owner, workspace, id);
      else if (kind === "connection") this.tables.deactivateConnection(owner, workspace, id);
      else this.tables.deactivateGrant(owner, workspace, id);
      if (kind === "session") this.deactivateDescendants(owner, workspace, id);
      if (kind === "grant") {
        const grant = this.tables.grantSession(owner, workspace, id);
        if (grant) this.deactivateDescendants(owner, workspace, grant.session);
      }
      this.audit(owner, workspace, null, null, "allow", `${kind}_revoked`);
    });
    this.listeners.fire(owner, workspace);
  }

  recordDisclosure(owner: string, workspace: string, sessionId: string, resource: string, version: string): void {
    this.tables.upsertDisclosure(owner, workspace, sessionId, resource, version);
  }

  disclosures(owner: string, workspace: string, sessionId: string): Array<{ resource: string; version: string }> {
    return this.tables.disclosures(owner, workspace, sessionId);
  }

  audit(owner: string, workspace: string, principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): void {
    this.tables.insertAudit(owner, workspace, randomUUID(), principal, conversation, outcome, reason, this.now());
  }

  currentTime(): number { return this.now(); }

  listConnections(owner: string, workspace: string): ConsumerConnectionView[] {
    return this.tables.listConnections(owner, workspace).map((row) => connectionView(row));
  }

  listAssignments(owner: string, workspace: string): ConsumerAssignmentView[] {
    return this.tables.listPrincipals(owner, workspace).map((row) => {
      const permission = permissionSchema.parse(JSON.parse(row.permission));
      return {
        id: row.id, connectionId: row.connection, subject: row.subject, accountId: row.account, scope: permission.scope,
        resources: permission.resources ?? null, agents: permission.agents, revision: row.revision, active: row.active === 1,
      };
    });
  }

  listAudit(owner: string, workspace: string, limit: number): ConsumerAuditView[] {
    const capped = Number.isFinite(limit) ? Math.min(Math.max(0, Math.floor(limit)), 200) : 0;
    if (capped === 0) return [];
    return this.tables.listAudit(owner, workspace, capped).map((row) => ({
      at: row.at, principalId: row.principal, conversationId: row.conversation,
      outcome: row.outcome === "allow" ? "allow" : "deny", reason: row.reason,
    }));
  }

  disableConnection(owner: string, workspace: string, id: string): void {
    const row = this.connectionRow(owner, workspace, id);
    const config = JSON.parse(row.config) as Record<string, unknown>;
    if (config.kind === "oidc" || config.kind === "service") {
      this.tables.updateConnection(owner, workspace, id, JSON.stringify({ ...config, status: "disabled" }), 0);
    } else {
      this.tables.deactivateConnection(owner, workspace, id);
    }
    this.audit(owner, workspace, null, null, "allow", "connection_disabled");
  }

  rotateOidcSecret(owner: string, workspace: string, id: string, clientSecret: string): void {
    this.readStoredOidc(owner, workspace, id);
    if (!validClientSecret(clientSecret)) throw new ConsumerAccessError("identity.setup_required");
    this.tables.updateConnectionSecret(owner, workspace, id, clientSecret);
  }

  markOidcTested(owner: string, workspace: string, id: string): void {
    const row = this.connectionRow(owner, workspace, id);
    const config = this.readStoredOidc(owner, workspace, id);
    this.writeOidc(owner, workspace, { ...config, tested: true }, row.active === 1 ? 1 : 0);
  }

  oidcTested(owner: string, workspace: string, id: string): boolean {
    return this.readStoredOidc(owner, workspace, id).tested === true;
  }

  setFreshnessMs(owner: string, workspace: string, id: string, freshnessMs: number): void {
    const row = this.connectionRow(owner, workspace, id);
    const config = this.readStoredOidc(owner, workspace, id);
    if (!validFreshness(freshnessMs)) throw new ConsumerAccessError("identity.setup_required");
    this.writeOidc(owner, workspace, { ...config, freshnessMs }, row.active === 1 ? 1 : 0);
  }

  setRevocationSource(owner: string, workspace: string, connectionIdValue: string, url: string | null): void {
    const row = this.connectionRow(owner, workspace, connectionIdValue);
    const config = this.readStoredOidc(owner, workspace, connectionIdValue);
    if (url === null) {
      const { revocationUrl: _removed, ...rest } = config;
      this.writeOidc(owner, workspace, rest, row.active === 1 ? 1 : 0);
      return;
    }
    let parsed: URL;
    let issuer: URL;
    try {
      parsed = new URL(url);
      issuer = new URL(config.issuer);
    } catch {
      throw new ConsumerAccessError("identity.setup_required");
    }
    const loopback = issuer.protocol === "http:" && isLoopbackHostname(issuer.hostname);
    if (parsed.origin !== issuer.origin || parsed.username || parsed.password || parsed.search || parsed.hash
      || (parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)))) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    this.writeOidc(owner, workspace, { ...config, revocationUrl: parsed.origin + parsed.pathname }, row.active === 1 ? 1 : 0);
  }

  registerChannel(owner: string, workspace: string, input: Omit<ChannelConnectionRecord, "active" | "assurance"> & { assurance?: ChannelAssurance }): void {
    const id = connectionId(input.id);
    const channelConnectionId = connectionId(input.channelConnectionId);
    if (!CHANNEL_PROVIDERS.includes(input.provider) || !input.agentId || input.agentId.length > 128) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    const reply = input.unmappedReply.trim();
    if (reply.length < 1 || reply.length > 500) throw new ConsumerAccessError("identity.setup_required");
    const permission = permissionSchema.parse(input.permission);
    if ((permission.scope === "selected" && !permission.resources?.length) || !permission.agents.includes(input.agentId)
      || !permission.actions.includes("conversation:use")) throw new ConsumerAccessError("identity.setup_required");
    const assurance: ChannelAssurance = input.provider === "agentmail" || input.provider === "email" ? "address_only" : "provider_verified";
    if (input.assurance !== undefined && input.assurance !== assurance) throw new ConsumerAccessError("identity.setup_required");
    this.tables.transaction(() => {
      const taken = this.tables.listConnections(owner, workspace);
      if (taken.some((row) => row.id === id)) throw new ConsumerAccessError("identity.setup_required");
      for (const row of taken) {
        const config = JSON.parse(row.config) as { kind?: string; channelConnectionId?: string };
        if (config.kind === "channel" && config.channelConnectionId === channelConnectionId) throw new ConsumerAccessError("identity.setup_required");
      }
      this.tables.insertConnection(owner, workspace, id, JSON.stringify({
        kind: "channel", id, channelConnectionId, agentId: input.agentId, provider: input.provider, assurance,
        unmappedReply: reply, permission, status: "active",
      }), null, 1);
      this.audit(owner, workspace, null, null, "allow", "channel_registered");
    });
  }

  findChannelConnection(owner: string, workspace: string, agentId: string, channelConnectionId: string, provider: string): ChannelConnectionRecord | undefined {
    const matches = this.tables.listConnections(owner, workspace).flatMap((row) => {
      const parsed = readChannel(row.config, row.active === 1);
      return parsed && parsed.agentId === agentId && parsed.channelConnectionId === channelConnectionId && parsed.provider === provider ? [parsed] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  principalState(owner: string, workspace: string, connectionIdValue: string, subject: string): { id: string; accountId: string; mappingSource: string; active: boolean; revision: number } | undefined {
    const row = this.tables.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
    if (!row) return undefined;
    return { id: row.id, accountId: row.account, mappingSource: row.mapping_source, active: row.active === 1, revision: row.revision };
  }

  upsertLookupPrincipal(owner: string, workspace: string, connectionIdValue: string, subject: string, accountId: string): string {
    const row = this.connectionRow(owner, workspace, connectionIdValue);
    const channel = readChannel(row.config, row.active === 1);
    if (!channel || !channel.active || channel.id !== connectionIdValue) throw new ConsumerAccessError("identity.verification_required");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) throw new ConsumerAccessError("identity.verification_required");
    return this.tables.transaction(() => {
      const existing = this.principalState(owner, workspace, connectionIdValue, subject);
      if (existing && !existing.active) throw new ConsumerAccessError("identity.verification_required");
      if (!existing) {
        const id = randomUUID();
        this.tables.upsertPrincipal(owner, workspace, id, connectionIdValue, subject, accountId, "lookup", JSON.stringify(channel.permission));
        return id;
      }
      if (existing.accountId !== accountId) this.tables.updateLookupAccount(owner, workspace, existing.id, accountId);
      return existing.id;
    });
  }

  latestChannelSession(owner: string, workspace: string, principalId: string, agentId: string): { sessionId: string; grantActive: boolean; expires: number } | undefined {
    const row = this.tables.latestSession(owner, workspace, principalId, agentId);
    if (!row) return undefined;
    return { sessionId: row.id, grantActive: row.grant_active === 1, expires: row.expires };
  }

  bindingFor(owner: string, workspace: string, conversation: string): { sessionId: string; agentId: string } | undefined {
    const row = this.tables.bindingFor(owner, workspace, conversation);
    return row ? { sessionId: row.session, agentId: row.agent } : undefined;
  }

  openChannelSession(owner: string, workspace: string, connectionIdValue: string, agentId: string, subject: string, expiresAt: number, assurance: ChannelAssurance): { sessionId: string; token: string } {
    return this.tables.transaction(() => {
      const row = this.connectionRow(owner, workspace, connectionIdValue);
      const channel = readChannel(row.config, row.active === 1);
      if (!channel || !channel.active || channel.agentId !== agentId || channel.assurance !== assurance) {
        throw new ConsumerAccessError("identity.verification_required");
      }
      // Admission checks the latest grant before it calls here, but a revoke can land between that read and
      // this write. Checking again in the same transaction keeps a revoked sender from getting a new grant.
      const principal = this.tables.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
      const latest = principal ? this.tables.latestSession(owner, workspace, principal.id, agentId) : undefined;
      if (latest && latest.grant_active !== 1 && latest.expires > this.now()) throw new ConsumerAccessError("identity.verification_required");
      const token = this.establishSession(owner, workspace, connectionIdValue, agentId, subject, `channel:${randomUUID()}`, expiresAt, assurance);
      return { sessionId: digest(token), token };
    });
  }

  registerService(owner: string, workspace: string, id: string, accountId: string, permission: ConsumerPermission): void {
    const serviceId = connectionId(id);
    const parsed = permissionSchema.parse(permission);
    if (!accountId || (parsed.scope === "selected" && !parsed.resources?.length)) throw new ConsumerAccessError("identity.setup_required");
    this.tables.transaction(() => {
      const existing = this.tables.getConnection(owner, workspace, serviceId);
      if (existing) throw new ConsumerAccessError("identity.setup_required");
      this.tables.insertConnection(owner, workspace, serviceId, JSON.stringify({ kind: "service", id: serviceId, status: "active" }), null, 1);
      this.assign(owner, workspace, serviceId, `service:${serviceId}`, accountId, "service", parsed);
    });
  }

  openServiceAuthority(owner: string, workspace: string, agentId: string): ConsumerAuthority {
    const matches = this.tables.servicePrincipals(owner, workspace).filter((row) => {
      const config = JSON.parse(row.config) as { kind?: string };
      if (config.kind !== "service" || !row.subject.startsWith("service:")) return false;
      const permission = permissionSchema.safeParse(JSON.parse(row.permission));
      return permission.success && permission.data.agents.includes(agentId) && permission.data.actions.includes("conversation:use");
    });
    if (matches.length !== 1) throw new ConsumerAccessError("identity.not_available");
    const match = matches[0]!;
    const token = this.establishSession(owner, workspace, match.connection, agentId, match.subject, `service:${randomUUID()}`, this.now() + SERVICE_SESSION_MS);
    return this.resolve(owner, workspace, digest(token), agentId);
  }

  narrowAuthority(owner: string, workspace: string, parent: ConsumerAuthority, childAgentId: string, narrowing: { actions?: string[]; resources?: string[] | null; expiresAt?: number }): ConsumerAuthority {
    const live = this.resolve(owner, workspace, parent.sessionId, parent.agentId);
    if (live.principal.id !== parent.principal.id || live.principal.revision !== parent.principal.revision || live.grantId !== parent.grantId) {
      throw new ConsumerAccessError("identity.not_available");
    }
    const request = narrowing as { actions?: string[]; resources?: string[] | null; expiresAt?: number; subject?: string; principalId?: string };
    if (request.subject !== undefined && request.subject !== live.principal.subject) throw new ConsumerAccessError("identity.not_available");
    if (request.principalId !== undefined && request.principalId !== live.principal.id) throw new ConsumerAccessError("identity.not_available");
    if (!childAgentId || !live.principal.permission.agents.includes(childAgentId)) throw new ConsumerAccessError("identity.not_available");
    let actions = live.actions;
    if (request.actions !== undefined) {
      if (request.actions.some((action) => !live.actions.includes(action))) throw new ConsumerAccessError("identity.not_available");
      actions = live.actions.filter((action) => request.actions!.includes(action));
    }
    let resources = live.resources;
    if (request.resources != null) {
      const parentResources = live.resources;
      if (parentResources && request.resources.some((id) => !parentResources.includes(id))) throw new ConsumerAccessError("identity.not_available");
      resources = [...request.resources];
    }
    let expiresAt = live.expiresAt;
    if (request.expiresAt !== undefined) {
      if (!Number.isFinite(request.expiresAt) || request.expiresAt > live.expiresAt) throw new ConsumerAccessError("identity.not_available");
      expiresAt = request.expiresAt;
    }
    if (expiresAt <= this.now()) throw new ConsumerAccessError("identity.not_available");
    const evidenceAt = this.evidenceAt(owner, workspace, live.sessionId);
    const token = randomBytes(32).toString("base64url");
    const sessionId = digest(token);
    const grantId = randomUUID();
    this.tables.transaction(() => {
      const current = this.resolve(owner, workspace, live.sessionId, live.agentId);
      if (current.principal.revision !== live.principal.revision || current.grantId !== live.grantId || current.expiresAt !== live.expiresAt
        || JSON.stringify(current.actions) !== JSON.stringify(live.actions) || JSON.stringify(current.resources) !== JSON.stringify(live.resources)) {
        throw new ConsumerAccessError("identity.not_available");
      }
      this.tables.insertSession(owner, workspace, {
        id: sessionId, principal: live.principal.id, agent: childAgentId, expires: expiresAt,
        principalRevision: live.principal.revision, parentSession: live.sessionId, evidenceAt,
      });
      const parentGrant = this.tables.grantById(owner, workspace, live.grantId);
      this.tables.insertGrant(owner, workspace, {
        id: grantId, session: sessionId, actions: JSON.stringify(actions), resources: resources ? JSON.stringify(resources) : null,
        expires: expiresAt, assurance: parentGrant?.assurance ?? null, elevatedAssurance: parentGrant?.elevated_assurance ?? null,
        elevatedUntil: parentGrant?.elevated_until ?? null,
      });
    });
    return this.resolve(owner, workspace, sessionId, childAgentId);
  }

  touchEvidence(owner: string, workspace: string, sessionId: string, at: number): void {
    if (this.tables.setEvidence(owner, workspace, sessionId, at) !== 1) throw new ConsumerAccessError("identity.not_available");
  }

  evidenceAt(owner: string, workspace: string, sessionId: string): number | null {
    return this.tables.evidenceAt(owner, workspace, sessionId);
  }

  saveRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): void {
    if (token !== null && (token.length < 8 || token.length > 512 || /\s/.test(token))) throw new ConsumerAccessError("identity.not_available");
    if (this.tables.setRefreshSecret(owner, workspace, sessionId, token) !== 1) throw new ConsumerAccessError("identity.not_available");
  }

  refreshSecret(owner: string, workspace: string, sessionId: string): string | null {
    return this.tables.sessionLink(owner, workspace, sessionId)?.refresh_secret ?? null;
  }

  refreshMaterial(owner: string, workspace: string, sessionId: string): { holderId: string; secret: string } | null {
    const seen = new Set<string>();
    let current: string | null = sessionId;
    while (current && !seen.has(current) && seen.size < 8) {
      seen.add(current);
      const row = this.tables.sessionLink(owner, workspace, current);
      if (!row || row.active !== 1) return null;
      if (typeof row.refresh_secret === "string" && row.refresh_secret.length > 0) return { holderId: current, secret: row.refresh_secret };
      current = row.parent_session;
    }
    return null;
  }

  sessionAssurance(owner: string, workspace: string, sessionId: string): SessionAssurance {
    const protection = this.sessionProtection(owner, workspace, sessionId);
    if (protection.kind !== "channel") return "signed_in";
    const grant = this.tables.activeGrantBySession(owner, workspace, sessionId);
    const now = this.now();
    if (grant?.elevated_assurance === "signed_in" && typeof grant.elevated_until === "number" && grant.elevated_until > now) return "signed_in";
    if (grant?.assurance === "provider_verified" || grant?.assurance === "address_only") return grant.assurance;
    return "address_only";
  }

  insertStepUp(owner: string, workspace: string, input: { token: string; channelSessionId: string; agentId: string; accountId: string; principalId: string; expiresAt: number }): void {
    this.tables.deleteExpiredStepUp(owner, workspace, this.now());
    this.tables.insertStepUp(owner, workspace, digest(input.token), input.channelSessionId, input.agentId, input.accountId, input.principalId, input.expiresAt);
  }

  peekStepUp(owner: string, workspace: string, token: string): { channelSessionId: string; agentId: string; accountId: string; principalId: string } | undefined {
    const row = this.tables.stepUp(owner, workspace, digest(token));
    if (!row || row.used !== 0 || row.expires <= this.now()) return undefined;
    return { channelSessionId: row.session, agentId: row.agent, accountId: row.account, principalId: row.principal };
  }

  consumeStepUp(owner: string, workspace: string, token: string): { channelSessionId: string; agentId: string; accountId: string; principalId: string } | undefined {
    const now = this.now();
    const tokenHash = digest(token);
    const row = this.tables.stepUp(owner, workspace, tokenHash);
    if (!row) {
      this.audit(owner, workspace, null, null, "deny", "step_up_denied_invalid");
      return undefined;
    }
    if (row.expires <= now) {
      this.audit(owner, workspace, row.principal, null, "deny", "step_up_denied_expired");
      return undefined;
    }
    if (row.used !== 0) {
      this.audit(owner, workspace, row.principal, null, "deny", "step_up_denied_used");
      return undefined;
    }
    if (this.tables.consumeStepUp(owner, workspace, tokenHash) !== 1) {
      this.audit(owner, workspace, row.principal, null, "deny", "step_up_denied_used");
      return undefined;
    }
    return { channelSessionId: row.session, agentId: row.agent, accountId: row.account, principalId: row.principal };
  }

  elevateChannelSession(owner: string, workspace: string, sessionId: string, assurance: SessionAssurance, until: number): void {
    if (assurance !== "signed_in" || until <= this.now()) return;
    if (this.tables.elevateGrant(owner, workspace, sessionId, assurance, until) !== 1) throw new ConsumerAccessError("identity.not_available");
    this.listeners.fire(owner, workspace);
  }

  sessionProtection(owner: string, workspace: string, sessionId: string): SessionProtection {
    const link = this.tables.protection(owner, workspace, sessionId);
    if (!link) throw new ConsumerAccessError("identity.not_available");
    const config = JSON.parse(link.config) as { kind?: string; issuer?: string; freshnessMs?: number; revocationUrl?: string | null };
    const grant = this.tables.grantAssurance(owner, workspace, sessionId);
    const kind = config.kind === "oidc" || config.kind === "service" || config.kind === "channel" ? config.kind : "handoff";
    const freshnessMs = kind === "oidc" && validFreshness(config.freshnessMs) ? config.freshnessMs : DEFAULT_OIDC_FRESHNESS_MS;
    const assurance = grant?.assurance === "provider_verified" || grant?.assurance === "address_only" ? grant.assurance : null;
    return {
      kind, connectionId: link.connectionId, issuer: typeof config.issuer === "string" ? config.issuer : null,
      evidenceAt: link.evidenceAt, freshnessMs, revocationUrl: typeof config.revocationUrl === "string" ? config.revocationUrl : null,
      hasRefresh: this.refreshMaterial(owner, workspace, sessionId) !== null, assurance,
    };
  }

  private authorityFrom(workspace: string, sessionId: string, agentId: string, row: ResolveRecord): ConsumerAuthority {
    const permission = permissionSchema.parse(JSON.parse(row.permission));
    if (!permission.agents.includes(agentId) || !permission.actions.includes("conversation:use")) throw new ConsumerAccessError("identity.not_available");
    const principal: ConsumerPrincipal = {
      id: row.id, workspaceId: workspace, connectionId: row.connection, subject: row.subject, accountId: row.account,
      mappingSource: row.mapping_source, revision: row.revision, permission,
    };
    return {
      principal, sessionId, grantId: row.grant_id, agentId,
      expiresAt: Math.min(row.session_expires, row.grant_expires),
      actions: JSON.parse(row.actions) as string[], resources: row.resources ? JSON.parse(row.resources) as string[] : null,
    };
  }

  private connectionConfig(owner: string, workspace: string, id: string, activeOnly: boolean): Record<string, unknown> {
    const row = this.tables.getConnection(owner, workspace, id);
    if (!row || (activeOnly && row.active !== 1)) throw new ConsumerAccessError(activeOnly ? "identity.verification_required" : "identity.setup_required");
    return JSON.parse(row.config) as Record<string, unknown>;
  }

  private readStoredOidc(owner: string, workspace: string, id: string): OidcStored {
    const config = this.connectionConfig(owner, workspace, id, false);
    if (config.kind !== "oidc" || config.subjectClaim !== "sub" || typeof config.secret === "string") {
      throw new ConsumerAccessError("identity.setup_required");
    }
    return config as OidcStored;
  }

  private writeOidc(owner: string, workspace: string, config: OidcStored, active: 0 | 1): void {
    this.tables.updateConnection(owner, workspace, config.id, JSON.stringify({ ...config, kind: "oidc" }), active);
  }

  private connectionRow(owner: string, workspace: string, id: string): { config: string; active: number } {
    const row = this.tables.getConnection(owner, workspace, id);
    if (!row) throw new ConsumerAccessError("identity.setup_required");
    return row;
  }

  private deactivateDescendants(owner: string, workspace: string, sessionId: string): void {
    for (const child of this.tables.activeChildSessionIds(owner, workspace, sessionId)) {
      this.tables.deactivateSession(owner, workspace, child);
      this.tables.deactivateGrantsForSession(owner, workspace, child);
      this.deactivateDescendants(owner, workspace, child);
    }
  }

  private purgeExpiredSessions(owner: string, workspace: string): void {
    const expired = this.tables.expiredSessionIds(owner, workspace, this.now());
    for (const id of expired) {
      this.tables.deleteBindingsForSession(owner, workspace, id);
      this.tables.deleteDisclosuresForSession(owner, workspace, id);
      this.tables.deleteGrantsForSession(owner, workspace, id);
      this.tables.deleteStepUpsForSession(owner, workspace, id);
      this.tables.deleteSession(owner, workspace, id);
    }
  }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
