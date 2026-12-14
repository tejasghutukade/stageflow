import { beforeEach, describe, expect, it } from "vitest";
import type { IdentityStorePort } from "../identity/storePort.js";
import type { HandoffConnection } from "../identity/storeModel.js";
import { ConsumerAccessError, type ConsumerPermission } from "../identity/types.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../owner/ownerScope.js";

const OTHER = ownerScope("other");
const WS = "ws";
const START = 1_700_000_000_000;

const permission = (agent = "support"): ConsumerPermission => ({
  scope: "own",
  agents: [agent],
  actions: ["conversation:use", "order:read"],
});

function handoff(id = "app", agentId = "support"): HandoffConnection {
  return {
    id,
    issuer: "https://idp.example",
    agentId,
    audience: `stageflow:${WS}:${agentId}`,
    algorithms: ["ES256"],
    publicJwks: { keys: [{ kty: "EC", crv: "P-256", x: "aa", y: "bb" }] },
  };
}

async function admit(store: IdentityStorePort, owner: OwnerScope, subject = "alice", assertion = `assert-${subject}`): Promise<{ token: string; sessionId: string }> {
  await store.registerHandoff(owner, WS, handoff());
  await store.assign(owner, WS, "app", subject, subject, "directory", permission());
  const token = await store.establishSession(owner, WS, "app", "support", subject, assertion, START + 60_000);
  const authority = await store.authenticate(owner, WS, token, "support");
  return { token, sessionId: authority.sessionId };
}

export function defineIdentityStoreConformance(
  name: string,
  create: (now: () => number) => IdentityStorePort | Promise<IdentityStorePort>,
): void {
  describe(`identity store (${name})`, () => {
    let now = START;
    let store: IdentityStorePort;

    beforeEach(async () => {
      now = START;
      store = await create(() => now);
    });

    it("registers a principal and a connection for one owner", async () => {
      await store.registerHandoff(LOCAL_OWNER, WS, handoff());
      const id = await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", permission());
      expect((await store.listConnections(LOCAL_OWNER, WS)).map((row) => row.id)).toEqual(["app"]);
      expect(await store.principalState(LOCAL_OWNER, WS, "app", "alice")).toMatchObject({ id, accountId: "acct", active: true, revision: 1 });
      expect(await store.listAssignments(LOCAL_OWNER, WS)).toMatchObject([{ id, subject: "alice", active: true }]);
      await expect(store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", permission(), 0)).rejects.toThrow(ConsumerAccessError);
      expect((await store.listAudit(LOCAL_OWNER, WS, 10)).some((row) => row.reason === "permission_assigned")).toBe(true);
    });

    it("binds a session, rejects a replay, and drops it after expiry or revocation", async () => {
      const { token, sessionId } = await admit(store, LOCAL_OWNER);
      await store.bind(LOCAL_OWNER, WS, "chat", sessionId, "support", 1);
      const live = await store.conversation(LOCAL_OWNER, WS, "chat", sessionId, "support", 1);
      expect(live.principal.subject).toBe("alice");
      expect(await store.bindingFor(LOCAL_OWNER, WS, "chat")).toEqual({ sessionId, agentId: "support" });
      await store.recordDisclosure(LOCAL_OWNER, WS, sessionId, "order-1", "v1");
      expect(await store.disclosures(LOCAL_OWNER, WS, sessionId)).toEqual([{ resource: "order-1", version: "v1" }]);
      await expect(store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-alice", START + 60_000)).rejects.toThrow(/UNIQUE constraint failed: identity_replays/);
      await store.revoke(LOCAL_OWNER, WS, "principal", live.principal.id);
      await expect(store.authenticate(LOCAL_OWNER, WS, token, "support")).rejects.toThrow(ConsumerAccessError);
      await store.assign(LOCAL_OWNER, WS, "app", "bob", "bob", "directory", permission());
      const next = await store.establishSession(LOCAL_OWNER, WS, "app", "support", "bob", "assert-bob", START + 60_000);
      now = START + 120_000;
      await expect(store.authenticate(LOCAL_OWNER, WS, next, "support")).rejects.toThrow(ConsumerAccessError);
    });

    it("uses an OIDC transaction once and records a step-up once", async () => {
      await store.registerOidc(LOCAL_OWNER, WS, {
        id: "directory",
        issuer: "https://idp.example",
        clientId: "orders-app",
        agentId: "support",
        redirectUri: "https://host.example/api/public/chat/abcdefghijklmnop/oidc/callback",
        algorithms: ["ES256"],
      }, "client-secret-value");
      const secret = await store.oidcClientSecret(LOCAL_OWNER, WS, "directory");
      expect(secret).toBe("client-secret-value");
      await store.markOidcValidated(LOCAL_OWNER, WS, "directory");
      await store.markOidcTested(LOCAL_OWNER, WS, "directory");
      expect(await store.oidcTested(LOCAL_OWNER, WS, "directory")).toBe(true);
      await store.activateOidc(LOCAL_OWNER, WS, "directory");
      const state = "state-value-123456";
      await store.beginOidc(LOCAL_OWNER, WS, state, "directory", "support", "verifier-value-1234", "nonce-value-1234567", "https://host.example/cb", START + 60_000);
      expect((await store.consumeOidc(LOCAL_OWNER, WS, state)).connectionId).toBe("directory");
      await expect(store.consumeOidc(LOCAL_OWNER, WS, state)).rejects.toThrow(ConsumerAccessError);

      await store.registerChannel(LOCAL_OWNER, WS, {
        id: "sms",
        channelConnectionId: "chan-1",
        agentId: "help",
        provider: "telegram",
        unmappedReply: "Sign in first.",
        permission: permission("help"),
      });
      const principalId = await store.upsertLookupPrincipal(LOCAL_OWNER, WS, "sms", "12345", "acct-1");
      const opened = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 60_000, "provider_verified");
      expect(await store.sessionAssurance(LOCAL_OWNER, WS, opened.sessionId)).toBe("provider_verified");
      await store.insertStepUp(LOCAL_OWNER, WS, { token: "step-up-token-value", channelSessionId: opened.sessionId, agentId: "help", accountId: "acct-1", principalId, expiresAt: START + 60_000 });
      expect((await store.peekStepUp(LOCAL_OWNER, WS, "step-up-token-value"))?.accountId).toBe("acct-1");
      expect(await store.consumeStepUp(LOCAL_OWNER, WS, "step-up-token-value")).toMatchObject({ principalId });
      expect(await store.consumeStepUp(LOCAL_OWNER, WS, "step-up-token-value")).toBeUndefined();
      expect((await store.listAudit(LOCAL_OWNER, WS, 20)).some((row) => row.reason === "step_up_denied_used")).toBe(true);
    });

    it("refuses a new channel grant while the latest one is revoked and unexpired", async () => {
      await store.registerChannel(LOCAL_OWNER, WS, {
        id: "sms", channelConnectionId: "chan-1", agentId: "help", provider: "telegram", unmappedReply: "Sign in first.", permission: permission("help"),
      });
      const principalId = await store.upsertLookupPrincipal(LOCAL_OWNER, WS, "sms", "12345", "acct-1");
      const first = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 60_000, "provider_verified");
      const grant = await store.resolve(LOCAL_OWNER, WS, first.sessionId, "help");
      await store.revoke(LOCAL_OWNER, WS, "grant", grant.grantId);
      expect(await store.latestChannelSession(LOCAL_OWNER, WS, principalId, "help")).toMatchObject({ sessionId: first.sessionId, grantActive: false });
      await expect(store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 120_000, "provider_verified")).rejects.toThrow(ConsumerAccessError);
      now = START + 60_001;
      const next = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 120_000, "provider_verified");
      expect(next.sessionId).not.toBe(first.sessionId);
    });

    it("purges an expired session that an unused step-up link still points at", async () => {
      await store.registerChannel(LOCAL_OWNER, WS, {
        id: "sms", channelConnectionId: "chan-1", agentId: "help", provider: "telegram", unmappedReply: "Sign in first.", permission: permission("help"),
      });
      const principalId = await store.upsertLookupPrincipal(LOCAL_OWNER, WS, "sms", "12345", "acct-1");
      const opened = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 60_000, "provider_verified");
      await store.insertStepUp(LOCAL_OWNER, WS, { token: "step-up-token-value", channelSessionId: opened.sessionId, agentId: "help", accountId: "acct-1", principalId, expiresAt: START + 600_000 });
      now = START + 120_000;
      const next = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 180_000, "provider_verified");
      expect(next.sessionId).not.toBe(opened.sessionId);
      expect(await store.peekStepUp(LOCAL_OWNER, WS, "step-up-token-value")).toBeUndefined();
    });

    it("keeps channel, step-up, refresh and evidence rows inside the owner", async () => {
      await store.registerChannel(LOCAL_OWNER, WS, {
        id: "sms", channelConnectionId: "chan-1", agentId: "help", provider: "telegram", unmappedReply: "Sign in first.", permission: permission("help"),
      });
      const principalId = await store.upsertLookupPrincipal(LOCAL_OWNER, WS, "sms", "12345", "acct-1");
      const opened = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 60_000, "provider_verified");
      await store.insertStepUp(LOCAL_OWNER, WS, { token: "step-up-token-value", channelSessionId: opened.sessionId, agentId: "help", accountId: "acct-1", principalId, expiresAt: START + 60_000 });
      await store.touchEvidence(LOCAL_OWNER, WS, opened.sessionId, START + 5);
      await store.saveRefreshSecret(LOCAL_OWNER, WS, opened.sessionId, "refresh-token-value");
      await store.registerOidc(LOCAL_OWNER, WS, {
        id: "directory", issuer: "https://idp.example", clientId: "orders-app", agentId: "support",
        redirectUri: "https://host.example/api/public/chat/abcdefghijklmnop/oidc/callback", algorithms: ["ES256"],
      }, "client-secret-value");
      await store.registerHandoff(LOCAL_OWNER, WS, handoff());
      await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", permission());
      const token = await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-alice", START + 60_000);
      const authority = await store.authenticate(LOCAL_OWNER, WS, token, "support");

      // The same reads under LOCAL_OWNER find the rows, so an empty answer for OTHER is not vacuous.
      expect(await store.findChannelConnection(LOCAL_OWNER, WS, "help", "chan-1", "telegram")).toBeDefined();
      expect(await store.latestChannelSession(LOCAL_OWNER, WS, principalId, "help")).toMatchObject({ sessionId: opened.sessionId });
      expect(await store.evidenceAt(LOCAL_OWNER, WS, opened.sessionId)).toBe(START + 5);
      expect(await store.refreshSecret(LOCAL_OWNER, WS, opened.sessionId)).toBe("refresh-token-value");
      expect(await store.refreshMaterial(LOCAL_OWNER, WS, opened.sessionId)).not.toBeNull();

      expect(await store.findChannelConnection(OTHER, WS, "help", "chan-1", "telegram")).toBeUndefined();
      expect(await store.latestChannelSession(OTHER, WS, principalId, "help")).toBeUndefined();
      expect(await store.principalState(OTHER, WS, "sms", "12345")).toBeUndefined();
      expect(await store.evidenceAt(OTHER, WS, opened.sessionId)).toBeNull();
      expect(await store.refreshSecret(OTHER, WS, opened.sessionId)).toBeNull();
      expect(await store.refreshMaterial(OTHER, WS, opened.sessionId)).toBeNull();
      expect(await store.peekStepUp(OTHER, WS, "step-up-token-value")).toBeUndefined();
      expect(await store.consumeStepUp(OTHER, WS, "step-up-token-value")).toBeUndefined();

      await expect(store.openChannelSession(OTHER, WS, "sms", "help", "12345", START + 60_000, "provider_verified")).rejects.toThrow(ConsumerAccessError);
      await expect(store.upsertLookupPrincipal(OTHER, WS, "sms", "12345", "acct-2")).rejects.toThrow();
      await expect(store.admit(OTHER, WS, handoff(), "alice", "assert-other", START + 60_000)).rejects.toThrow(ConsumerAccessError);
      await expect(store.narrowAuthority(OTHER, WS, authority, "helper", {})).rejects.toThrow(ConsumerAccessError);
      await expect(store.rotateOidcSecret(OTHER, WS, "directory", "rotated-secret-value")).rejects.toThrow(ConsumerAccessError);
      await expect(store.setFreshnessMs(OTHER, WS, "directory", 60_000)).rejects.toThrow(ConsumerAccessError);
      await expect(store.setRevocationSource(OTHER, WS, "directory", null)).rejects.toThrow(ConsumerAccessError);
      await store.elevateChannelSession(OTHER, WS, opened.sessionId, "signed_in", START + 60_000).catch(() => undefined);
      await store.revoke(OTHER, WS, "session", opened.sessionId).catch(() => undefined);

      let otherChanges = 0;
      const stop = await store.onChange(OTHER, WS, () => { otherChanges += 1; });
      await store.assign(LOCAL_OWNER, WS, "app", "bob", "bob", "directory", permission());
      stop();
      expect(otherChanges).toBe(0);

      expect(await store.principalState(LOCAL_OWNER, WS, "sms", "12345")).toMatchObject({ accountId: "acct-1", active: true });
      expect(await store.sessionAssurance(LOCAL_OWNER, WS, opened.sessionId)).toBe("provider_verified");
      expect(await store.latestChannelSession(LOCAL_OWNER, WS, principalId, "help")).toMatchObject({ grantActive: true });
      expect(await store.oidcClientSecret(LOCAL_OWNER, WS, "directory")).toBe("client-secret-value");
      expect(await store.consumeStepUp(LOCAL_OWNER, WS, "step-up-token-value")).toMatchObject({ principalId });
    });

    it("lets two owners use the same ids without seeing or blocking each other", async () => {
      const local = await admit(store, LOCAL_OWNER);
      const other = await admit(store, OTHER);
      await store.bind(LOCAL_OWNER, WS, "chat", local.sessionId, "support", 1);
      await store.bind(OTHER, WS, "chat", other.sessionId, "support", 1);
      await store.recordDisclosure(LOCAL_OWNER, WS, local.sessionId, "order-1", "v1");
      await store.recordDisclosure(OTHER, WS, other.sessionId, "order-1", "v2");
      expect(await store.bindingFor(LOCAL_OWNER, WS, "chat")).toEqual({ sessionId: local.sessionId, agentId: "support" });
      expect(await store.bindingFor(OTHER, WS, "chat")).toEqual({ sessionId: other.sessionId, agentId: "support" });
      expect(await store.disclosures(OTHER, WS, other.sessionId)).toEqual([{ resource: "order-1", version: "v2" }]);
      await store.revoke(OTHER, WS, "principal", (await store.authenticate(OTHER, WS, other.token, "support")).principal.id);
      await expect(store.authenticate(OTHER, WS, other.token, "support")).rejects.toThrow(ConsumerAccessError);
      expect((await store.authenticate(LOCAL_OWNER, WS, local.token, "support")).principal.subject).toBe("alice");
    });

    it("keeps every method inside the owner it was called with", async () => {
      await store.registerHandoff(LOCAL_OWNER, WS, handoff());
      await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", permission());
      const token = await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-alice", START + 60_000);
      const authority = await store.authenticate(LOCAL_OWNER, WS, token, "support");
      await store.bind(LOCAL_OWNER, WS, "chat", authority.sessionId, "support", 1);
      await store.recordDisclosure(LOCAL_OWNER, WS, authority.sessionId, "order-1", "v1");
      await store.audit(LOCAL_OWNER, WS, authority.principal.id, "chat", "allow", "noted");
      await store.registerOidc(LOCAL_OWNER, WS, {
        id: "directory", issuer: "https://idp.example", clientId: "orders-app", agentId: "support",
        redirectUri: "https://host.example/api/public/chat/abcdefghijklmnop/oidc/callback", algorithms: ["ES256"],
      }, "client-secret-value");
      await store.markOidcValidated(LOCAL_OWNER, WS, "directory");
      await store.activateOidc(LOCAL_OWNER, WS, "directory");
      await store.beginOidc(LOCAL_OWNER, WS, "state-value-123456", "directory", "support", "verifier-value-1234", "nonce-value-1234567", "https://host.example/cb", START + 60_000);
      await store.registerService(LOCAL_OWNER, WS, "svc", "acct", permission());

      expect(await store.listConnections(OTHER, WS)).toEqual([]);
      expect(await store.listAssignments(OTHER, WS)).toEqual([]);
      expect(await store.listAudit(OTHER, WS, 20)).toEqual([]);
      expect(await store.disclosures(OTHER, WS, authority.sessionId)).toEqual([]);
      expect(await store.bindingFor(OTHER, WS, "chat")).toBeUndefined();
      expect(await store.principalState(OTHER, WS, "app", "alice")).toBeUndefined();
      await expect(store.connection(OTHER, WS, "app")).rejects.toThrow(ConsumerAccessError);
      await expect(store.authenticate(OTHER, WS, token, "support")).rejects.toThrow(ConsumerAccessError);
      await expect(store.resolve(OTHER, WS, authority.sessionId, "support")).rejects.toThrow(ConsumerAccessError);
      await expect(store.oidcClientSecret(OTHER, WS, "directory")).rejects.toThrow(ConsumerAccessError);
      await expect(store.consumeOidc(OTHER, WS, "state-value-123456")).rejects.toThrow(ConsumerAccessError);
      await expect(store.openServiceAuthority(OTHER, WS, "support")).rejects.toThrow(ConsumerAccessError);
      await expect(store.conversation(OTHER, WS, "chat", authority.sessionId, "support")).rejects.toThrow(ConsumerAccessError);
      await expect(store.oidcConnection(OTHER, WS, "directory")).rejects.toThrow(ConsumerAccessError);
      await expect(store.oidcSetup(OTHER, WS, "directory")).rejects.toThrow(ConsumerAccessError);
      await expect(store.oidcTested(OTHER, WS, "directory")).rejects.toThrow(ConsumerAccessError);
      await expect(store.sessionProtection(OTHER, WS, authority.sessionId)).rejects.toThrow(ConsumerAccessError);
      await expect(store.disableConnection(OTHER, WS, "app")).rejects.toThrow(ConsumerAccessError);
      await expect(store.touchEvidence(OTHER, WS, authority.sessionId, START)).rejects.toThrow(ConsumerAccessError);
      await expect(store.saveRefreshSecret(OTHER, WS, authority.sessionId, "refresh-token-value")).rejects.toThrow(ConsumerAccessError);
      expect(await store.findChannelConnection(OTHER, WS, "support", "none", "telegram")).toBeUndefined();
      expect(await store.latestChannelSession(OTHER, WS, authority.principal.id, "support")).toBeUndefined();
      expect(await store.evidenceAt(OTHER, WS, authority.sessionId)).toBeNull();
      expect(await store.refreshSecret(OTHER, WS, authority.sessionId)).toBeNull();
      expect(await store.refreshMaterial(OTHER, WS, authority.sessionId)).toBeNull();
      expect(await store.peekStepUp(OTHER, WS, "no-such-token")).toBeUndefined();
      await store.revoke(OTHER, WS, "principal", authority.principal.id);
      expect((await store.authenticate(LOCAL_OWNER, WS, token, "support")).principal.subject).toBe("alice");

      await store.registerHandoff(OTHER, WS, handoff());
      expect((await store.listConnections(LOCAL_OWNER, WS)).some((row) => row.id === "app" && row.kind === "handoff")).toBe(true);
      expect(await store.listConnections(OTHER, WS)).toHaveLength(1);
      await expect(store.registerHandoff(LOCAL_OWNER, "somewhere-else", handoff("other-app"))).rejects.toThrow(/another Workspace/);
    });
  });
}
