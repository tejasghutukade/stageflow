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

async function admit(store: IdentityStorePort, owner: OwnerScope, subject = "alice", assertion = `assert-${subject}`, setUp = true): Promise<{ token: string; sessionId: string }> {
  if (setUp) {
    await store.registerHandoff(owner, WS, handoff());
    await store.assign(owner, WS, "app", subject, subject, "directory", permission());
  }
  const token = await store.establishSession(owner, WS, "app", "support", subject, assertion, START + 60_000);
  const authority = await store.authenticate(owner, WS, token, "support");
  return { token, sessionId: authority.sessionId };
}

/** Each round starts the later calls a little further into the first, so some round lands between its read and its write. */
const ROUNDS = 24;
const OVERLAP_TIMEOUT_MS = 60_000;

/** Even rounds wait on the event loop, for a driver that does; odd rounds only on microtasks, for one in memory. */
async function turns(round: number): Promise<void> {
  for (let turn = 0; turn < round; turn += 1) {
    if (round % 2 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    else await Promise.resolve();
  }
}

async function settled<T>(call: Promise<T>): Promise<PromiseSettledResult<T>> {
  return (await Promise.allSettled([call]))[0];
}

/** Two calls at once, then two more after `round` turns. */
async function overlap<T>(round: number, call: () => Promise<T>): Promise<Array<PromiseSettledResult<T>>> {
  const first = [settled(call()), settled(call())];
  await turns(round);
  return await Promise.all([...first, settled(call()), settled(call())]);
}

function expectOneWinner<T>(calls: Array<PromiseSettledResult<T>>, code: string): T {
  const won = calls.filter((call) => call.status === "fulfilled");
  expect(won).toHaveLength(1);
  for (const call of calls) if (call.status === "rejected") expect(call.reason).toMatchObject({ _tag: "ConsumerAccessError", code });
  return won[0]!.value;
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

    it("replaces a person's account and permission when they are assigned again", async () => {
      const wide: ConsumerPermission = { scope: "selected", agents: ["support", "helper"], actions: ["conversation:use", "order:read"], resources: ["order-1", "order-2"] };
      const narrow: ConsumerPermission = { scope: "selected", agents: ["support"], actions: ["conversation:use"], resources: ["order-1"] };
      await store.registerHandoff(LOCAL_OWNER, WS, handoff());
      const id = await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct-1", "directory", wide);
      const before = await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-1", START + 60_000);
      expect(await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct-2", "manual", narrow)).toBe(id);
      expect(await store.principalState(LOCAL_OWNER, WS, "app", "alice")).toEqual({ id, accountId: "acct-2", mappingSource: "manual", active: true, revision: 2 });
      expect(await store.listAssignments(LOCAL_OWNER, WS)).toMatchObject([{ id, accountId: "acct-2", agents: ["support"], resources: ["order-1"], revision: 2 }]);
      await expect(store.authenticate(LOCAL_OWNER, WS, before, "support")).rejects.toThrow(ConsumerAccessError);
      await expect(store.establishSession(LOCAL_OWNER, WS, "app", "helper", "alice", "assert-2", START + 60_000)).rejects.toThrow(ConsumerAccessError);
      const after = await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-3", START + 60_000);
      expect(await store.authenticate(LOCAL_OWNER, WS, after, "support")).toMatchObject({ actions: ["conversation:use"], resources: ["order-1"], principal: { accountId: "acct-2" } });
    });

    it("binds a session, rejects a replay, and drops it after expiry or revocation", async () => {
      const { token, sessionId } = await admit(store, LOCAL_OWNER);
      await store.bind(LOCAL_OWNER, WS, "chat", sessionId, "support", 1);
      const live = await store.conversation(LOCAL_OWNER, WS, "chat", sessionId, "support", 1);
      expect(live.principal.subject).toBe("alice");
      expect(await store.bindingFor(LOCAL_OWNER, WS, "chat")).toEqual({ sessionId, agentId: "support" });
      await store.recordDisclosure(LOCAL_OWNER, WS, sessionId, "order-1", "v1");
      expect(await store.disclosures(LOCAL_OWNER, WS, sessionId)).toEqual([{ resource: "order-1", version: "v1" }]);
      await expect(store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-alice", START + 60_000)).rejects.toMatchObject({ _tag: "ConsumerAccessError", code: "identity.replayed" });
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
    });

    it("undoes everything a refused call had already changed", async () => {
      const { sessionId } = await admit(store, LOCAL_OWNER);
      await store.bind(LOCAL_OWNER, WS, "chat", sessionId, "support", 1);
      await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-later", START + 600_000);
      now = START + 120_000;
      // Admission removes expired sessions and their bindings before it finds that the assertion was used.
      await expect(store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-later", START + 600_000)).rejects.toMatchObject({ code: "identity.replayed" });
      expect(await store.bindingFor(LOCAL_OWNER, WS, "chat")).toEqual({ sessionId, agentId: "support" });
      await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", "assert-next", START + 600_000);
      expect(await store.bindingFor(LOCAL_OWNER, WS, "chat")).toBeUndefined();
    });

    it("refuses a second workspace, or keeps it apart from the first", async () => {
      await store.registerHandoff(LOCAL_OWNER, WS, handoff());
      const accepted = await store.registerHandoff(LOCAL_OWNER, "somewhere-else", handoff("other-app")).then(() => true, () => false);
      if (accepted) {
        expect((await store.listConnections(LOCAL_OWNER, "somewhere-else")).map((row) => row.id)).toEqual(["other-app"]);
        await expect(store.connection(LOCAL_OWNER, "somewhere-else", "app")).rejects.toThrow(ConsumerAccessError);
      } else {
        await expect(store.listConnections(LOCAL_OWNER, "somewhere-else")).rejects.toThrow();
      }
      expect((await store.listConnections(LOCAL_OWNER, WS)).map((row) => row.id)).toEqual(["app"]);
    });

    describe("overlapping calls", { timeout: OVERLAP_TIMEOUT_MS }, () => {
      it("lets one of several uses of a step-up token win", async () => {
        await store.registerChannel(LOCAL_OWNER, WS, {
          id: "sms", channelConnectionId: "chan-1", agentId: "help", provider: "telegram", unmappedReply: "Sign in first.", permission: permission("help"),
        });
        const principalId = await store.upsertLookupPrincipal(LOCAL_OWNER, WS, "sms", "12345", "acct-1");
        const opened = await store.openChannelSession(LOCAL_OWNER, WS, "sms", "help", "12345", START + 60_000, "provider_verified");
        for (let round = 0; round < ROUNDS; round += 1) {
          const token = `step-up-token-${round}`;
          await store.insertStepUp(LOCAL_OWNER, WS, { token, channelSessionId: opened.sessionId, agentId: "help", accountId: "acct-1", principalId, expiresAt: START + 60_000 });
          const uses = await overlap(round, () => store.consumeStepUp(LOCAL_OWNER, WS, token));
          expect(uses.map((use) => use.status)).toEqual(uses.map(() => "fulfilled"));
          expect(uses.filter((use) => use.status === "fulfilled" && use.value !== undefined)).toHaveLength(1);
        }
      });

      it("lets one of several uses of an OIDC state win", async () => {
        await store.registerOidc(LOCAL_OWNER, WS, {
          id: "directory", issuer: "https://idp.example", clientId: "orders-app", agentId: "support",
          redirectUri: "https://host.example/api/public/chat/abcdefghijklmnop/oidc/callback", algorithms: ["ES256"],
        }, "client-secret-value");
        await store.markOidcValidated(LOCAL_OWNER, WS, "directory");
        await store.activateOidc(LOCAL_OWNER, WS, "directory");
        for (let round = 0; round < ROUNDS; round += 1) {
          const state = `state-value-123456-${round}`;
          await store.beginOidc(LOCAL_OWNER, WS, state, "directory", "support", "verifier-value-1234", "nonce-value-1234567", "https://host.example/cb", START + 60_000);
          expectOneWinner(await overlap(round, () => store.consumeOidc(LOCAL_OWNER, WS, state)), "identity.verification_required");
        }
      });

      it("admits an assertion once and leaves nothing behind for the others", async () => {
        await store.registerHandoff(LOCAL_OWNER, WS, handoff());
        await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", permission());
        for (let round = 0; round < ROUNDS; round += 1) {
          const attempts = await overlap(round, () => store.admit(LOCAL_OWNER, WS, handoff(), "alice", `assertion-${round}`, START + 60_000));
          const token = expectOneWinner(attempts, "identity.replayed");
          expect((await store.authenticate(LOCAL_OWNER, WS, token, "support")).principal.subject).toBe("alice");
          expect((await store.listAudit(LOCAL_OWNER, WS, 200)).filter((row) => row.reason === "admitted")).toHaveLength(round + 1);
        }
      });

      it("lets one of several writers of the same revision win", async () => {
        await store.registerHandoff(LOCAL_OWNER, WS, handoff());
        for (let round = 0; round < ROUNDS; round += 1) {
          expectOneWinner(await overlap(round, () => store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", permission(), round)), "identity.conflict");
        }
        expect(await store.principalState(LOCAL_OWNER, WS, "app", "alice")).toMatchObject({ revision: ROUNDS });
      });

      it("does not bind a conversation to a session once its revoke has finished", async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const { token, sessionId } = await admit(store, LOCAL_OWNER, "alice", `assert-${round}`, round === 0);
          const bindings: Array<{ chat: string; done: Promise<PromiseSettledResult<void>> }> = [];
          const bind = (chat: string) => bindings.push({ chat, done: settled(store.bind(LOCAL_OWNER, WS, chat, sessionId, "support", 1)) });
          for (let index = 0; index < 3; index += 1) bind(`chat-${round}-${index}`);
          await turns(round);
          const revoking = store.revoke(LOCAL_OWNER, WS, "session", sessionId);
          for (let index = 3; index < 6; index += 1) {
            await turns(1 + (round % 2));
            bind(`chat-${round}-${index}`);
          }
          await revoking;
          // Each bind either committed before the revoke and shows here, or it must fail.
          const bound = await Promise.all(bindings.map(async ({ chat }) => await store.bindingFor(LOCAL_OWNER, WS, chat) !== undefined));
          const results = await Promise.all(bindings.map(({ done }) => done));
          expect(results.map((result) => result.status)).toEqual(bound.map((shown) => (shown ? "fulfilled" : "rejected")));
          for (const { chat } of bindings) {
            await expect(store.conversation(LOCAL_OWNER, WS, chat, sessionId, "support")).rejects.toThrow(ConsumerAccessError);
          }
          await expect(store.authenticate(LOCAL_OWNER, WS, token, "support")).rejects.toThrow(ConsumerAccessError);
        }
      });

      it("leaves no narrowed session usable after its parent is revoked", async () => {
        await store.registerHandoff(LOCAL_OWNER, WS, handoff());
        await store.assign(LOCAL_OWNER, WS, "app", "alice", "acct", "directory", { ...permission(), agents: ["support", "helper"] });
        for (let round = 0; round < ROUNDS; round += 1) {
          const token = await store.establishSession(LOCAL_OWNER, WS, "app", "support", "alice", `assert-${round}`, START + 60_000);
          const parent = await store.authenticate(LOCAL_OWNER, WS, token, "support");
          const narrowing = settled(store.narrowAuthority(LOCAL_OWNER, WS, parent, "helper", {}));
          await turns(round);
          await store.revoke(LOCAL_OWNER, WS, round % 2 === 0 ? "session" : "grant", round % 2 === 0 ? parent.sessionId : parent.grantId);
          const child = await narrowing;
          if (child.status === "rejected") expect(child.reason).toBeInstanceOf(ConsumerAccessError);
          else await expect(store.resolve(LOCAL_OWNER, WS, child.value.sessionId, "helper")).rejects.toThrow(ConsumerAccessError);
        }
      });
    });
  });
}
