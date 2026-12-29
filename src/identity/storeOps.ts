import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SessionAssurance } from "./assurance.js";
import type { IdentityRowReads, IdentityRows, ResolveRecord } from "./identityTables.js";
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

/** The rules that only read. Each method runs inside one `read` or `transaction` that the caller opened. */
export class IdentityReadRules<Rows extends IdentityRowReads = IdentityRowReads> {
  constructor(
    protected readonly rows: Rows,
    protected readonly now: () => number,
  ) {}

  async connection(owner: string, workspace: string, id: string): Promise<HandoffConnection> {
    const config = await this.connectionConfig(owner, workspace, id, true);
    if (config.kind === "oidc" || config.kind === "service" || config.kind === "channel") throw new ConsumerAccessError("identity.verification_required");
    return config as HandoffConnection;
  }

  async oidcConnection(owner: string, workspace: string, id: string): Promise<OidcConnection> {
    const row = await this.rows.getConnection(owner, workspace, id);
    const config = await this.readStoredOidc(owner, workspace, id);
    if (!row || row.active !== 1 || config.status !== "active") throw new ConsumerAccessError("identity.setup_required");
    return publicOidc(config);
  }

  async oidcSetup(owner: string, workspace: string, id: string): Promise<OidcConnection> {
    return publicOidc(await this.readStoredOidc(owner, workspace, id));
  }

  async oidcClientSecret(owner: string, workspace: string, id: string): Promise<string> {
    const row = await this.rows.getConnection(owner, workspace, id);
    if (!row?.secret) throw new ConsumerAccessError("identity.setup_required");
    return row.secret;
  }

  async authenticate(owner: string, workspace: string, token: string, agentId: string): Promise<ConsumerAuthority> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ConsumerAccessError("identity.verification_required");
    const authority = await this.resolve(owner, workspace, digest(token), agentId);
    if (authority.principal.subject.startsWith("service:")) throw new ConsumerAccessError("identity.verification_required");
    const kind = (await this.connectionConfig(owner, workspace, authority.principal.connectionId, false)).kind;
    if (kind === "channel") throw new ConsumerAccessError("identity.verification_required");
    return authority;
  }

  async resolve(owner: string, workspace: string, sessionId: string, agentId: string): Promise<ConsumerAuthority> {
    const row = await this.rows.resolve(owner, workspace, sessionId, agentId, this.now());
    if (!row) throw new ConsumerAccessError("identity.verification_required");
    return this.authorityFrom(workspace, sessionId, agentId, row);
  }

  async conversation(owner: string, workspace: string, conversation: string, sessionId: string, agentId: string, revision?: number): Promise<ConsumerAuthority> {
    const row = await this.rows.binding(owner, workspace, conversation, sessionId, agentId);
    if (!row || (revision !== undefined && row.revision !== revision)) throw new ConsumerAccessError("identity.not_available");
    return await this.resolve(owner, workspace, sessionId, agentId);
  }

  async disclosures(owner: string, workspace: string, sessionId: string): Promise<Array<{ resource: string; version: string }>> {
    return await this.rows.disclosures(owner, workspace, sessionId);
  }

  async listConnections(owner: string, workspace: string): Promise<ConsumerConnectionView[]> {
    return (await this.rows.listConnections(owner, workspace)).map((row) => connectionView(row));
  }

  async listAssignments(owner: string, workspace: string): Promise<ConsumerAssignmentView[]> {
    return (await this.rows.listPrincipals(owner, workspace)).map((row) => {
      const permission = permissionSchema.parse(JSON.parse(row.permission));
      return {
        id: row.id, connectionId: row.connection, subject: row.subject, accountId: row.account, scope: permission.scope,
        resources: permission.resources ?? null, agents: permission.agents, revision: row.revision, active: row.active === 1,
      };
    });
  }

  async listAudit(owner: string, workspace: string, limit: number): Promise<ConsumerAuditView[]> {
    const capped = Number.isFinite(limit) ? Math.min(Math.max(0, Math.floor(limit)), 200) : 0;
    if (capped === 0) return [];
    return (await this.rows.listAudit(owner, workspace, capped)).map((row) => ({
      at: row.at, principalId: row.principal, conversationId: row.conversation,
      outcome: row.outcome === "allow" ? "allow" : "deny", reason: row.reason,
    }));
  }

  async oidcTested(owner: string, workspace: string, id: string): Promise<boolean> {
    return (await this.readStoredOidc(owner, workspace, id)).tested === true;
  }

  async findChannelConnection(owner: string, workspace: string, agentId: string, channelConnectionId: string, provider: string): Promise<ChannelConnectionRecord | undefined> {
    const matches = (await this.rows.listConnections(owner, workspace)).flatMap((row) => {
      const parsed = readChannel(row.config, row.active === 1);
      return parsed && parsed.agentId === agentId && parsed.channelConnectionId === channelConnectionId && parsed.provider === provider ? [parsed] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  async principalState(owner: string, workspace: string, connectionIdValue: string, subject: string): Promise<{ id: string; accountId: string; mappingSource: string; active: boolean; revision: number } | undefined> {
    const row = await this.rows.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
    if (!row) return undefined;
    return { id: row.id, accountId: row.account, mappingSource: row.mapping_source, active: row.active === 1, revision: row.revision };
  }

  async latestChannelSession(owner: string, workspace: string, principalId: string, agentId: string): Promise<{ sessionId: string; grantActive: boolean; expires: number } | undefined> {
    const row = await this.rows.latestSession(owner, workspace, principalId, agentId);
    if (!row) return undefined;
    return { sessionId: row.id, grantActive: row.grant_active === 1, expires: row.expires };
  }

  async bindingFor(owner: string, workspace: string, conversation: string): Promise<{ sessionId: string; agentId: string } | undefined> {
    const row = await this.rows.bindingFor(owner, workspace, conversation);
    return row ? { sessionId: row.session, agentId: row.agent } : undefined;
  }

  async evidenceAt(owner: string, workspace: string, sessionId: string): Promise<number | null> {
    return await this.rows.evidenceAt(owner, workspace, sessionId);
  }

  async refreshSecret(owner: string, workspace: string, sessionId: string): Promise<string | null> {
    return (await this.rows.sessionLink(owner, workspace, sessionId))?.refresh_secret ?? null;
  }

  async refreshMaterial(owner: string, workspace: string, sessionId: string): Promise<{ holderId: string; secret: string } | null> {
    const seen = new Set<string>();
    let current: string | null = sessionId;
    while (current && !seen.has(current) && seen.size < 8) {
      seen.add(current);
      const row = await this.rows.sessionLink(owner, workspace, current);
      if (!row || row.active !== 1) return null;
      if (typeof row.refresh_secret === "string" && row.refresh_secret.length > 0) return { holderId: current, secret: row.refresh_secret };
      current = row.parent_session;
    }
    return null;
  }

  async sessionAssurance(owner: string, workspace: string, sessionId: string): Promise<SessionAssurance> {
    const protection = await this.sessionProtection(owner, workspace, sessionId);
    if (protection.kind !== "channel") return "signed_in";
    const grant = await this.rows.activeGrantBySession(owner, workspace, sessionId);
    const now = this.now();
    if (grant?.elevated_assurance === "signed_in" && typeof grant.elevated_until === "number" && grant.elevated_until > now) return "signed_in";
    if (grant?.assurance === "provider_verified" || grant?.assurance === "address_only") return grant.assurance;
    return "address_only";
  }

  async peekStepUp(owner: string, workspace: string, token: string): Promise<{ channelSessionId: string; agentId: string; accountId: string; principalId: string } | undefined> {
    const row = await this.rows.stepUp(owner, workspace, digest(token));
    if (!row || row.used !== 0 || row.expires <= this.now()) return undefined;
    return { channelSessionId: row.session, agentId: row.agent, accountId: row.account, principalId: row.principal };
  }

  async sessionProtection(owner: string, workspace: string, sessionId: string): Promise<SessionProtection> {
    const link = await this.rows.protection(owner, workspace, sessionId);
    if (!link) throw new ConsumerAccessError("identity.not_available");
    const config = JSON.parse(link.config) as { kind?: string; issuer?: string; freshnessMs?: number; revocationUrl?: string | null };
    const grant = await this.rows.grantAssurance(owner, workspace, sessionId);
    const kind = config.kind === "oidc" || config.kind === "service" || config.kind === "channel" ? config.kind : "handoff";
    const freshnessMs = kind === "oidc" && validFreshness(config.freshnessMs) ? config.freshnessMs : DEFAULT_OIDC_FRESHNESS_MS;
    const assurance = grant?.assurance === "provider_verified" || grant?.assurance === "address_only" ? grant.assurance : null;
    return {
      kind, connectionId: link.connectionId, issuer: typeof config.issuer === "string" ? config.issuer : null,
      evidenceAt: link.evidenceAt, freshnessMs, revocationUrl: typeof config.revocationUrl === "string" ? config.revocationUrl : null,
      hasRefresh: await this.refreshMaterial(owner, workspace, sessionId) !== null, assurance,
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

  protected async connectionConfig(owner: string, workspace: string, id: string, activeOnly: boolean): Promise<Record<string, unknown>> {
    const row = await this.rows.getConnection(owner, workspace, id);
    if (!row || (activeOnly && row.active !== 1)) throw new ConsumerAccessError(activeOnly ? "identity.verification_required" : "identity.setup_required");
    return JSON.parse(row.config) as Record<string, unknown>;
  }

  protected async readStoredOidc(owner: string, workspace: string, id: string): Promise<OidcStored> {
    const config = await this.connectionConfig(owner, workspace, id, false);
    if (config.kind !== "oidc" || config.subjectClaim !== "sub" || typeof config.secret === "string") {
      throw new ConsumerAccessError("identity.setup_required");
    }
    return config as OidcStored;
  }

  protected async connectionRow(owner: string, workspace: string, id: string): Promise<{ config: string; active: number }> {
    const row = await this.rows.getConnection(owner, workspace, id);
    if (!row) throw new ConsumerAccessError("identity.setup_required");
    return row;
  }
}

/**
 * The rules that change rows. Each method runs inside one `transaction` that the caller opened, so what it read still
 * holds when it writes, and a method may call another without nesting. A method that throws writes nothing.
 */
export class IdentityRules extends IdentityReadRules<IdentityRows> {
  async registerHandoff(owner: string, workspace: string, connection: HandoffConnection): Promise<void> {
    if (!connection.id || !connection.issuer || !connection.agentId || !connection.audience || !connection.algorithms.length
      || connection.algorithms.some((algorithm) => !["RS256", "ES256", "EdDSA"].includes(algorithm))
      || !connection.publicJwks.keys.length || connection.publicJwks.keys.some((key) => key.d !== undefined || key.k !== undefined)) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    await this.rows.insertConnection(owner, workspace, { id: connection.id, config: JSON.stringify(connection), secret: null, active: 1 });
    await this.audit(owner, workspace, null, null, "allow", "connection_registered");
  }

  async registerOidc(owner: string, workspace: string, input: Omit<OidcConnection, "status" | "subjectClaim"> & { freshnessMs?: number }, clientSecret: string, allowLoopback = false): Promise<void> {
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
    await this.rows.insertConnection(owner, workspace, { id, config: JSON.stringify(config), secret: clientSecret, active: 0 });
    await this.audit(owner, workspace, null, null, "allow", "oidc_registered");
  }

  async markOidcValidated(owner: string, workspace: string, id: string): Promise<void> {
    const config = await this.readStoredOidc(owner, workspace, id);
    if (config.status !== "draft" && config.status !== "validated") throw new ConsumerAccessError("identity.setup_required");
    await this.writeOidc(owner, workspace, { ...config, status: "validated" }, 0);
  }

  async activateOidc(owner: string, workspace: string, id: string): Promise<void> {
    const config = await this.readStoredOidc(owner, workspace, id);
    if (config.status !== "validated") throw new ConsumerAccessError("identity.setup_required");
    await this.writeOidc(owner, workspace, { ...config, status: "active" }, 1);
    await this.audit(owner, workspace, null, null, "allow", "oidc_activated");
  }

  async beginOidc(owner: string, workspace: string, state: string, connectionIdValue: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): Promise<void> {
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(state) || !/^[A-Za-z0-9_-]{16,256}$/.test(verifier) || !/^[A-Za-z0-9_-]{16,256}$/.test(nonce)) {
      throw new ConsumerAccessError("identity.verification_required");
    }
    await this.oidcConnection(owner, workspace, connectionIdValue);
    await this.rows.deleteExpiredOidc(owner, workspace, this.now());
    await this.rows.insertOidc(owner, workspace, { state, connection: connectionIdValue, agent: agentId, verifier, nonce, redirect, expires: expiresAt });
  }

  async consumeOidc(owner: string, workspace: string, state: string): Promise<{ connectionId: string; agentId: string; verifier: string; nonce: string; redirect: string }> {
    const row = await this.rows.consumeOidc(owner, workspace, state, this.now());
    if (!row) throw new ConsumerAccessError("identity.verification_required");
    return { connectionId: row.connection, agentId: row.agent, verifier: row.verifier, nonce: row.nonce, redirect: row.redirect };
  }

  async assign(owner: string, workspace: string, connectionIdValue: string, subject: string, accountId: string, mappingSource: string, permission: ConsumerPermission, expectedRevision?: number): Promise<string> {
    await this.connectionConfig(owner, workspace, connectionIdValue, false);
    const parsed = permissionSchema.parse(permission);
    if (!subject || !accountId || !mappingSource || (parsed.scope === "selected" && !parsed.resources?.length)) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    const existing = await this.rows.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
    if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) throw new ConsumerAccessError("identity.conflict");
    const principalId = existing?.id ?? randomUUID();
    await this.rows.upsertPrincipal(owner, workspace, {
      id: principalId, connection: connectionIdValue, subject, account: accountId, mappingSource, permission: JSON.stringify(parsed),
    });
    await this.audit(owner, workspace, principalId, null, "allow", "permission_assigned");
    return principalId;
  }

  async admit(owner: string, workspace: string, connection: HandoffConnection, subject: string, assertionId: string, expiresAt: number): Promise<string> {
    const current = await this.connection(owner, workspace, connection.id);
    if (JSON.stringify(current) !== JSON.stringify(connection)) throw new ConsumerAccessError("identity.verification_required");
    return await this.establishSession(owner, workspace, connection.id, connection.agentId, subject, assertionId, expiresAt);
  }

  async establishSession(owner: string, workspace: string, connectionIdValue: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: ChannelAssurance): Promise<string> {
    const connection = await this.rows.getConnection(owner, workspace, connectionIdValue);
    if (!connection || connection.active !== 1) throw new ConsumerAccessError("identity.verification_required");
    const principal = await this.rows.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
    if (!principal || principal.active !== 1 || expiresAt <= this.now()) throw new ConsumerAccessError("identity.verification_required");
    const permission = permissionSchema.parse(JSON.parse(principal.permission));
    if (!permission.agents.includes(agentId) || !permission.actions.includes("conversation:use")) throw new ConsumerAccessError("identity.not_available");
    await this.purgeExpiredSessions(owner, workspace);
    await this.rows.deleteExpiredReplays(owner, workspace, this.now());
    if (!await this.rows.insertReplay(owner, workspace, { connection: connectionIdValue, assertion: assertionId, expires: expiresAt })) throw new ConsumerAccessError("identity.replayed");
    const token = randomBytes(32).toString("base64url");
    const id = digest(token);
    await this.rows.insertSession(owner, workspace, {
      id, principal: principal.id, agent: agentId, expires: expiresAt, principalRevision: principal.revision, evidenceAt: this.now(),
    });
    await this.rows.insertGrant(owner, workspace, {
      id: randomUUID(), session: id, actions: JSON.stringify(permission.actions),
      resources: permission.resources ? JSON.stringify(permission.resources) : null, expires: expiresAt, assurance: assurance ?? null,
    });
    await this.audit(owner, workspace, principal.id, null, "allow", "admitted");
    return token;
  }

  async bind(owner: string, workspace: string, conversation: string, sessionId: string, agentId: string, revision: number): Promise<void> {
    await this.resolve(owner, workspace, sessionId, agentId);
    await this.rows.upsertBinding(owner, workspace, { conversation, session: sessionId, agent: agentId, revision });
  }

  async revoke(owner: string, workspace: string, kind: "session" | "principal" | "connection" | "grant", id: string): Promise<void> {
    if (kind === "session") await this.rows.deactivateSession(owner, workspace, id);
    else if (kind === "principal") await this.rows.deactivatePrincipal(owner, workspace, id);
    else if (kind === "connection") await this.rows.deactivateConnection(owner, workspace, id);
    else await this.rows.deactivateGrant(owner, workspace, id);
    if (kind === "session") await this.deactivateDescendants(owner, workspace, id);
    if (kind === "grant") {
      const grant = await this.rows.grantSession(owner, workspace, id);
      if (grant) await this.deactivateDescendants(owner, workspace, grant.session);
    }
    await this.audit(owner, workspace, null, null, "allow", `${kind}_revoked`);
  }

  async recordDisclosure(owner: string, workspace: string, sessionId: string, resource: string, version: string): Promise<void> {
    await this.rows.upsertDisclosure(owner, workspace, { session: sessionId, resource, version });
  }

  async audit(owner: string, workspace: string, principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): Promise<void> {
    await this.rows.insertAudit(owner, workspace, { id: randomUUID(), principal, conversation, outcome, reason, at: this.now() });
  }

  async disableConnection(owner: string, workspace: string, id: string): Promise<void> {
    const row = await this.connectionRow(owner, workspace, id);
    const config = JSON.parse(row.config) as Record<string, unknown>;
    if (config.kind === "oidc" || config.kind === "service") {
      await this.rows.updateConnection(owner, workspace, id, JSON.stringify({ ...config, status: "disabled" }), 0);
    } else {
      await this.rows.deactivateConnection(owner, workspace, id);
    }
    await this.audit(owner, workspace, null, null, "allow", "connection_disabled");
  }

  async rotateOidcSecret(owner: string, workspace: string, id: string, clientSecret: string): Promise<void> {
    await this.readStoredOidc(owner, workspace, id);
    if (!validClientSecret(clientSecret)) throw new ConsumerAccessError("identity.setup_required");
    await this.rows.updateConnectionSecret(owner, workspace, id, clientSecret);
  }

  async markOidcTested(owner: string, workspace: string, id: string): Promise<void> {
    const row = await this.connectionRow(owner, workspace, id);
    const config = await this.readStoredOidc(owner, workspace, id);
    await this.writeOidc(owner, workspace, { ...config, tested: true }, row.active === 1 ? 1 : 0);
  }

  async setFreshnessMs(owner: string, workspace: string, id: string, freshnessMs: number): Promise<void> {
    const row = await this.connectionRow(owner, workspace, id);
    const config = await this.readStoredOidc(owner, workspace, id);
    if (!validFreshness(freshnessMs)) throw new ConsumerAccessError("identity.setup_required");
    await this.writeOidc(owner, workspace, { ...config, freshnessMs }, row.active === 1 ? 1 : 0);
  }

  async setRevocationSource(owner: string, workspace: string, connectionIdValue: string, url: string | null): Promise<void> {
    const row = await this.connectionRow(owner, workspace, connectionIdValue);
    const config = await this.readStoredOidc(owner, workspace, connectionIdValue);
    if (url === null) {
      const { revocationUrl: _removed, ...rest } = config;
      await this.writeOidc(owner, workspace, rest, row.active === 1 ? 1 : 0);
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
    await this.writeOidc(owner, workspace, { ...config, revocationUrl: parsed.origin + parsed.pathname }, row.active === 1 ? 1 : 0);
  }

  async registerChannel(owner: string, workspace: string, input: Omit<ChannelConnectionRecord, "active" | "assurance"> & { assurance?: ChannelAssurance }): Promise<void> {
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
    const taken = await this.rows.listConnections(owner, workspace);
    if (taken.some((row) => row.id === id)) throw new ConsumerAccessError("identity.setup_required");
    for (const row of taken) {
      const config = JSON.parse(row.config) as { kind?: string; channelConnectionId?: string };
      if (config.kind === "channel" && config.channelConnectionId === channelConnectionId) throw new ConsumerAccessError("identity.setup_required");
    }
    await this.rows.insertConnection(owner, workspace, {
      id,
      config: JSON.stringify({
        kind: "channel", id, channelConnectionId, agentId: input.agentId, provider: input.provider, assurance,
        unmappedReply: reply, permission, status: "active",
      }),
      secret: null,
      active: 1,
    });
    await this.audit(owner, workspace, null, null, "allow", "channel_registered");
  }

  async upsertLookupPrincipal(owner: string, workspace: string, connectionIdValue: string, subject: string, accountId: string): Promise<string> {
    const row = await this.connectionRow(owner, workspace, connectionIdValue);
    const channel = readChannel(row.config, row.active === 1);
    if (!channel || !channel.active || channel.id !== connectionIdValue) throw new ConsumerAccessError("identity.verification_required");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) throw new ConsumerAccessError("identity.verification_required");
    const existing = await this.principalState(owner, workspace, connectionIdValue, subject);
    if (existing && !existing.active) throw new ConsumerAccessError("identity.verification_required");
    if (!existing) {
      const id = randomUUID();
      await this.rows.upsertPrincipal(owner, workspace, {
        id, connection: connectionIdValue, subject, account: accountId, mappingSource: "lookup", permission: JSON.stringify(channel.permission),
      });
      return id;
    }
    if (existing.accountId !== accountId) await this.rows.updateLookupAccount(owner, workspace, existing.id, accountId);
    return existing.id;
  }

  async openChannelSession(owner: string, workspace: string, connectionIdValue: string, agentId: string, subject: string, expiresAt: number, assurance: ChannelAssurance): Promise<{ sessionId: string; token: string }> {
    const row = await this.connectionRow(owner, workspace, connectionIdValue);
    const channel = readChannel(row.config, row.active === 1);
    if (!channel || !channel.active || channel.agentId !== agentId || channel.assurance !== assurance) {
      throw new ConsumerAccessError("identity.verification_required");
    }
    // Admission checks the latest grant before it calls here, but a revoke can land between that read and
    // this write. Checking again in the same transaction keeps a revoked sender from getting a new grant.
    const principal = await this.rows.getPrincipalBySubject(owner, workspace, connectionIdValue, subject);
    const latest = principal ? await this.rows.latestSession(owner, workspace, principal.id, agentId) : undefined;
    if (latest && latest.grant_active !== 1 && latest.expires > this.now()) throw new ConsumerAccessError("identity.verification_required");
    const token = await this.establishSession(owner, workspace, connectionIdValue, agentId, subject, `channel:${randomUUID()}`, expiresAt, assurance);
    return { sessionId: digest(token), token };
  }

  async registerService(owner: string, workspace: string, id: string, accountId: string, permission: ConsumerPermission): Promise<void> {
    const serviceId = connectionId(id);
    const parsed = permissionSchema.parse(permission);
    if (!accountId || (parsed.scope === "selected" && !parsed.resources?.length)) throw new ConsumerAccessError("identity.setup_required");
    const existing = await this.rows.getConnection(owner, workspace, serviceId);
    if (existing) throw new ConsumerAccessError("identity.setup_required");
    await this.rows.insertConnection(owner, workspace, {
      id: serviceId, config: JSON.stringify({ kind: "service", id: serviceId, status: "active" }), secret: null, active: 1,
    });
    await this.assign(owner, workspace, serviceId, `service:${serviceId}`, accountId, "service", parsed);
  }

  async openServiceAuthority(owner: string, workspace: string, agentId: string): Promise<ConsumerAuthority> {
    const matches = (await this.rows.servicePrincipals(owner, workspace)).filter((row) => {
      const config = JSON.parse(row.config) as { kind?: string };
      if (config.kind !== "service" || !row.subject.startsWith("service:")) return false;
      const permission = permissionSchema.safeParse(JSON.parse(row.permission));
      return permission.success && permission.data.agents.includes(agentId) && permission.data.actions.includes("conversation:use");
    });
    if (matches.length !== 1) throw new ConsumerAccessError("identity.not_available");
    const match = matches[0]!;
    const token = await this.establishSession(owner, workspace, match.connection, agentId, match.subject, `service:${randomUUID()}`, this.now() + SERVICE_SESSION_MS);
    return await this.resolve(owner, workspace, digest(token), agentId);
  }

  async narrowAuthority(owner: string, workspace: string, parent: ConsumerAuthority, childAgentId: string, narrowing: { actions?: string[]; resources?: string[] | null; expiresAt?: number }): Promise<ConsumerAuthority> {
    const live = await this.resolve(owner, workspace, parent.sessionId, parent.agentId);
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
    const evidenceAt = await this.evidenceAt(owner, workspace, live.sessionId);
    const token = randomBytes(32).toString("base64url");
    const sessionId = digest(token);
    const grantId = randomUUID();
    await this.rows.insertSession(owner, workspace, {
      id: sessionId, principal: live.principal.id, agent: childAgentId, expires: expiresAt,
      principalRevision: live.principal.revision, parentSession: live.sessionId, evidenceAt,
    });
    const parentGrant = await this.rows.grantById(owner, workspace, live.grantId);
    await this.rows.insertGrant(owner, workspace, {
      id: grantId, session: sessionId, actions: JSON.stringify(actions), resources: resources ? JSON.stringify(resources) : null,
      expires: expiresAt, assurance: parentGrant?.assurance ?? null, elevatedAssurance: parentGrant?.elevated_assurance ?? null,
      elevatedUntil: parentGrant?.elevated_until ?? null,
    });
    return await this.resolve(owner, workspace, sessionId, childAgentId);
  }

  async touchEvidence(owner: string, workspace: string, sessionId: string, at: number): Promise<void> {
    if (await this.rows.setEvidence(owner, workspace, sessionId, at) !== 1) throw new ConsumerAccessError("identity.not_available");
  }

  async saveRefreshSecret(owner: string, workspace: string, sessionId: string, token: string | null): Promise<void> {
    if (token !== null && (token.length < 8 || token.length > 512 || /\s/.test(token))) throw new ConsumerAccessError("identity.not_available");
    if (await this.rows.setRefreshSecret(owner, workspace, sessionId, token) !== 1) throw new ConsumerAccessError("identity.not_available");
  }

  async insertStepUp(owner: string, workspace: string, input: { token: string; channelSessionId: string; agentId: string; accountId: string; principalId: string; expiresAt: number }): Promise<void> {
    await this.rows.deleteExpiredStepUp(owner, workspace, this.now());
    await this.rows.insertStepUp(owner, workspace, {
      tokenHash: digest(input.token), session: input.channelSessionId, agent: input.agentId, account: input.accountId,
      principal: input.principalId, expires: input.expiresAt,
    });
  }

  async consumeStepUp(owner: string, workspace: string, token: string): Promise<{ channelSessionId: string; agentId: string; accountId: string; principalId: string } | undefined> {
    const now = this.now();
    const tokenHash = digest(token);
    const row = await this.rows.stepUp(owner, workspace, tokenHash);
    if (!row) {
      await this.audit(owner, workspace, null, null, "deny", "step_up_denied_invalid");
      return undefined;
    }
    if (row.expires <= now) {
      await this.audit(owner, workspace, row.principal, null, "deny", "step_up_denied_expired");
      return undefined;
    }
    if (row.used !== 0) {
      await this.audit(owner, workspace, row.principal, null, "deny", "step_up_denied_used");
      return undefined;
    }
    if (await this.rows.consumeStepUp(owner, workspace, tokenHash) !== 1) {
      await this.audit(owner, workspace, row.principal, null, "deny", "step_up_denied_used");
      return undefined;
    }
    return { channelSessionId: row.session, agentId: row.agent, accountId: row.account, principalId: row.principal };
  }

  async elevateChannelSession(owner: string, workspace: string, sessionId: string, assurance: SessionAssurance, until: number): Promise<boolean> {
    if (assurance !== "signed_in" || until <= this.now()) return false;
    if (await this.rows.elevateGrant(owner, workspace, sessionId, assurance, until) !== 1) throw new ConsumerAccessError("identity.not_available");
    return true;
  }

  private async writeOidc(owner: string, workspace: string, config: OidcStored, active: 0 | 1): Promise<void> {
    await this.rows.updateConnection(owner, workspace, config.id, JSON.stringify({ ...config, kind: "oidc" }), active);
  }

  private async deactivateDescendants(owner: string, workspace: string, sessionId: string): Promise<void> {
    for (const child of await this.rows.activeChildSessionIds(owner, workspace, sessionId)) {
      await this.rows.deactivateSession(owner, workspace, child);
      await this.rows.deactivateGrantsForSession(owner, workspace, child);
      await this.deactivateDescendants(owner, workspace, child);
    }
  }

  private async purgeExpiredSessions(owner: string, workspace: string): Promise<void> {
    const expired = await this.rows.expiredSessionIds(owner, workspace, this.now());
    for (const id of expired) {
      await this.rows.deleteBindingsForSession(owner, workspace, id);
      await this.rows.deleteDisclosuresForSession(owner, workspace, id);
      await this.rows.deleteGrantsForSession(owner, workspace, id);
      await this.rows.deleteStepUpsForSession(owner, workspace, id);
      await this.rows.deleteSession(owner, workspace, id);
    }
  }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
