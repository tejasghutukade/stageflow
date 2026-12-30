import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConsumerIdentityRuntime, MemoryIdentitySettingsStore } from "../src/identity/runtime.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import type { SecretChange } from "../src/secrets/secretSource.js";
import { handleIdentitySetupRoutes } from "../src/server/identitySetupRoutes.js";
import { startOrderApiFixture, type OrderApiFixture } from "./helpers/orderApiFixture.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const CREDENTIAL = "downstream-key";

async function home() {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-identity-runtime-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runtimeFor(dir: string, extra: Partial<ConstructorParameters<typeof ConsumerIdentityRuntime>[0]> = {}) {
  const runtime = new ConsumerIdentityRuntime({
  owner: LOCAL_OWNER, homeDir: dir, secretsFile: path.join(dir, "secrets", "identity-secrets.json"), workspaceId: "w", ...extra });
  cleanups.push(() => runtime.close());
  return runtime;
}

async function fixture(): Promise<OrderApiFixture> {
  const started = await startOrderApiFixture({ credential: CREDENTIAL });
  cleanups.push(() => started.close());
  return started;
}

describe("managed consumer identity runtime", () => {
  it("is off until enabled and fails closed while off", async () => {
    const runtime = runtimeFor(await home());
    runtime.init();
    expect(runtime.current()).toBeUndefined();
    expect(await runtime.status()).toMatchObject({ mode: "managed", enabled: false, workspaceId: "w", engine: { kind: "scope" } });
    await expect(runtime.setEngine({ kind: "scope" })).rejects.toThrowError("identity.setup_required");
    await expect(runtime.setOrders({ endpoint: "https://orders.example", audience: "orders", credential: "k" })).rejects.toThrowError("identity.setup_required");
  });

  it("keeps people, grants and settings across a restart", async () => {
    const dir = await home();
    const first = runtimeFor(dir);
    first.init();
    await first.enable();
    await first.current()!.registerService("nightly", "acct-reports", { scope: "workspace", agents: ["support"], actions: ["order:read", "conversation:use"] });
    first.close();

    const second = runtimeFor(dir);
    second.init();
    expect((await second.status()).enabled).toBe(true);
    expect((await second.current()!.listConnections()).map((row) => row.id)).toEqual(["nightly"]);
    expect(await second.current()!.listAssignments()).toEqual([expect.objectContaining({ subject: "service:nightly", accountId: "acct-reports" })]);
    expect((await stat(path.join(dir, "identity"))).mode & 0o077).toBe(0);
  });

  it("stays on the same authority object when the engine and orders change", async () => {
    const orders = await fixture();
    const runtime = runtimeFor(await home(), { allowLoopback: true });
    runtime.init();
    await runtime.enable();
    const authorization = runtime.current();
    await runtime.setEngine({ kind: "scope" });
    await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL });
    expect(runtime.current()).toBe(authorization);
  });

  it("validates the engine choice and reports a scope engine as sound", async () => {
    const runtime = runtimeFor(await home());
    runtime.init();
    await runtime.enable();
    await expect(runtime.setEngine({ kind: "cerbos", endpoint: "https://pdp.example.com" })).rejects.toThrowError("identity.setup_required");
    await expect(runtime.setEngine({ kind: "cerbos", endpoint: "not a url" })).rejects.toThrowError("identity.setup_required");
    expect((await runtime.status()).engine).toEqual({ kind: "scope" });
    await expect(runtime.testEngine()).resolves.toEqual({ ok: true, allowsOwn: true, deniesOther: true, reason: "ok" });
  });

  it("tells an unreachable engine apart from a policy that allows too much", async () => {
    const dir = await home();
    const respond = (effect: string | null): typeof fetch => (async (_url, init) => {
      if (effect === null) throw new Error("connect ECONNREFUSED");
      const body = JSON.parse(String(init?.body)) as { requestId: string; resources: Array<{ resource: { id: string; policyVersion: string } }> };
      const resource = body.resources[0]!.resource;
      return new Response(JSON.stringify({ requestId: body.requestId, results: [{ resource: { kind: "order", id: resource.id, policyVersion: resource.policyVersion }, actions: { read: effect } }] }));
    }) as typeof fetch;

    const down = runtimeFor(dir, { fetch: respond(null) });
    down.init();
    await down.enable();
    await down.setEngine({ kind: "cerbos", endpoint: "http://127.0.0.1:3592" });
    await expect(down.testEngine()).resolves.toMatchObject({ ok: false, reason: "unreachable" });
    down.close();

    const open = runtimeFor(dir, { fetch: respond("EFFECT_ALLOW") });
    open.init();
    await expect(open.testEngine()).resolves.toMatchObject({ ok: false, reason: "too_broad" });
  });

  it("keeps the order credential and private key out of settings, status and the database", async () => {
    const orders = await fixture();
    const dir = await home();
    const runtime = runtimeFor(dir, { allowLoopback: true });
    runtime.init();
    await runtime.enable();
    const status = await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL });
    expect(status.orders).toMatchObject({ configured: true, endpoint: orders.url, audience: "orders-api", hasCredential: true });
    expect(status.orders.signingKey?.publicJwk).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256" });
    expect(status.orders.signingKey?.publicJwk).not.toHaveProperty("d");
    const visible = JSON.stringify(status) + await readFile(path.join(dir, "identity", "settings.json"), "utf8");
    expect(visible).not.toContain(CREDENTIAL);
    const secrets = await readFile(path.join(dir, "secrets", "identity-secrets.json"), "utf8");
    expect(secrets).toContain(CREDENTIAL);
    expect((await stat(path.join(dir, "secrets", "identity-secrets.json"))).mode & 0o077).toBe(0);
  });

  it("refuses plain-http endpoints unless loopback is allowed and requires a first credential", async () => {
    const runtime = runtimeFor(await home());
    runtime.init();
    await runtime.enable();
    await expect(runtime.setOrders({ endpoint: "http://127.0.0.1:9", audience: "o", credential: "k" })).rejects.toThrowError("identity.setup_required");
    await expect(runtime.setOrders({ endpoint: "https://orders.example", audience: "o" })).rejects.toThrowError("identity.setup_required");
    await expect(runtime.setOrders({ endpoint: "https://orders.example", audience: "o", credential: "line\nbreak" })).rejects.toThrowError("identity.setup_required");
    expect((await runtime.status()).orders.configured).toBe(false);
  });

  it("tests the order API contract and verifies its own signature", async () => {
    const orders = await fixture();
    const runtime = runtimeFor(await home(), { allowLoopback: true });
    runtime.init();
    await runtime.enable();
    await expect(runtime.testOrders("order-a")).resolves.toEqual({ ok: false, reason: "not_configured" });
    await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL });
    await expect(runtime.testOrders("order-a")).resolves.toEqual({ ok: true, signingVerified: true, ownership: { version: "v1", assignedAccounts: 0 } });
    await expect(runtime.testOrders("missing")).resolves.toEqual({ ok: false, reason: "failed" });
    await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: "wrong-key" });
    await expect(runtime.testOrders("order-a")).resolves.toEqual({ ok: false, reason: "failed" });
    await expect(runtime.testOrders("../../etc")).rejects.toThrowError("identity.setup_required");
  });

  it("rotation publishes a different key id and public key", async () => {
    const orders = await fixture();
    const runtime = runtimeFor(await home(), { allowLoopback: true });
    runtime.init();
    await runtime.enable();
    const before = (await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL })).orders.signingKey!;
    const after = (await runtime.rotateSigningKey()).orders.signingKey!;
    expect(after.keyId).not.toBe(before.keyId);
    expect(after.publicJwk.x).not.toBe(before.publicJwk.x);
    await expect(runtime.testOrders("order-a")).resolves.toMatchObject({ ok: true, signingVerified: true });
  });

  it("removes the order API and its secrets", async () => {
    const orders = await fixture();
    const dir = await home();
    const runtime = runtimeFor(dir, { allowLoopback: true });
    runtime.init();
    await runtime.enable();
    await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL });
    const status = await runtime.clearOrders();
    expect(status.orders).toEqual({ configured: false, endpoint: null, audience: null, hasCredential: false, signingKey: null });
    expect(await readFile(path.join(dir, "secrets", "identity-secrets.json"), "utf8")).not.toContain(CREDENTIAL);
  });

  it("makes no order call without a signing key, also after a restart", async () => {
    const orders = await fixture();
    const dir = await home();
    const runtime = runtimeFor(dir, { allowLoopback: true });
    runtime.init();
    await runtime.enable();
    await runtime.setOrders({ endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL });
    const file = path.join(dir, "secrets", "identity-secrets.json");
    const { "identity-orders-signing-key": _key, ...rest } = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    await writeFile(file, JSON.stringify(rest));
    await expect(runtime.testOrders("order-a")).resolves.toEqual({ ok: false, reason: "no_signing_key" });
    runtime.close();
    const again = runtimeFor(dir, { allowLoopback: true });
    again.init();
    expect(again.current()).toBeDefined();
    await expect(again.testOrders("order-a")).resolves.toEqual({ ok: false, reason: "no_signing_key" });
  });

  it("sends nothing to the order API from a signed-in conversation once the signing key is gone", async () => {
    const dir = await home();
    const requested: string[] = [];
    const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
    const runtime = runtimeFor(dir, {
      allowLoopback: true,
      fetch: (async (input) => {
        const { pathname } = new URL(String(input));
        requested.push(pathname);
        if (pathname === "/stageflow/resolve-sender") return reply({ accountId: "account-a" });
        if (pathname === "/stageflow/orders-list") return reply({ resources: [] });
        return reply({ id: "order-a", workspaceId: "w", ownerAccountId: "account-a", assignedAccountIds: [], version: "v1" });
      }) as typeof fetch,
    });
    runtime.init();
    await runtime.enable();
    await runtime.setOrders({ endpoint: "http://127.0.0.1:9", audience: "orders-api", credential: CREDENTIAL });
    const auth = runtime.current()!;
    await auth.registerChannel({
      id: "sms-id", channelConnectionId: "sms", agentId: "help", provider: "imessage", unmappedReply: "Sign in first.",
      permission: { scope: "own", agents: ["help"], actions: ["conversation:use", "order:read", "order:list"] },
    });
    const admitted = await auth.admitChannelSender({
      agentId: "help", channelConnectionId: "sms", provider: "imessage", sender: "+14155550123", signal: AbortSignal.timeout(3_000),
    });
    if (admitted.outcome !== "admitted") throw new Error("expected admission");
    await auth.bind("conv", admitted.sessionId, "help", 1);
    const signal = AbortSignal.timeout(5_000);
    const list = auth.tools("conv", admitted.sessionId, "help").find((tool) => tool.name === "consumer_order_list")!;
    const check = () => auth.check("conv", admitted.sessionId, "help", "orders.status", { orderId: "order-a" }, signal);
    expect(await list.execute({}, signal)).toBe(JSON.stringify({ resources: [] }));
    await check();

    const file = path.join(dir, "secrets", "identity-secrets.json");
    const { "identity-orders-signing-key": _key, ...rest } = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    await writeFile(file, JSON.stringify(rest));
    requested.length = 0;
    await expect(list.execute({}, signal)).rejects.toThrow("identity.not_available");
    await expect(check()).rejects.toThrow("identity.not_available");
    expect(requested).toEqual([]);
  });

  it("turns off without losing data and fails protected paths closed", async () => {
    const dir = await home();
    const runtime = runtimeFor(dir);
    runtime.init();
    await runtime.enable();
    await runtime.current()!.registerService("nightly", "acct", { scope: "own", agents: ["support"], actions: ["order:read", "conversation:use"] });
    await runtime.disable();
    expect(runtime.current()).toBeUndefined();
    await runtime.enable();
    expect(await runtime.current()!.listConnections()).toHaveLength(1);
  });

  it("refuses enable when settings.resources is present but invalid", async () => {
    const dir = await home();
    const settingsPath = path.join(dir, "identity", "settings.json");
    mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, `${JSON.stringify({
      version: 1,
      enabled: false,
      engine: { kind: "scope" },
      resources: [{}],
    }, null, 2)}\n`, { mode: 0o600 });
    const runtime = runtimeFor(dir);
    runtime.init();
    await expect(runtime.enable()).rejects.toThrowError("identity.setup_required");
  });

  it("refuses a database that belongs to another Workspace", async () => {
    const dir = await home();
    const first = runtimeFor(dir);
    first.init();
    await first.enable();
    first.close();
    const other = runtimeFor(dir, { workspaceId: "someone-else" });
    other.init();
    expect((await other.status()).enabled).toBe(false);
    expect(other.current()).toBeUndefined();
  });
});

/** A networked source: every call takes a while, and a test may act during, or fail, a write. */
class SlowSecretSource extends MemorySecretSource {
  onWrite: (() => Promise<void> | void) | undefined;
  /** Runs once, inside the next read of the order credential, before its value is read. */
  onCredentialRead: (() => Promise<unknown>) | undefined;
  private wait() { return new Promise((resolve) => setTimeout(resolve, 3)); }
  override async get(...args: Parameters<MemorySecretSource["get"]>) {
    await this.wait();
    const hook = this.onCredentialRead;
    if (hook && args[2] === "identity-orders-credential") {
      this.onCredentialRead = undefined;
      await hook();
    }
    return super.get(...args);
  }
  override async has(...args: Parameters<MemorySecretSource["has"]>) { await this.wait(); return super.has(...args); }
  override async setMany(owner: Parameters<MemorySecretSource["setMany"]>[0], ns: "identity", changes: SecretChange[]) {
    await this.wait();
    await super.setMany(owner, ns, changes);
    await this.onWrite?.();
  }
}

describe("order API setup on a slow secret source", () => {
  const OLD = "http://127.0.0.1:9";
  const NEW = "http://127.0.0.1:10";

  async function started(extra: Partial<ConstructorParameters<typeof ConsumerIdentityRuntime>[0]> = {}) {
    const secrets = new SlowSecretSource();
    const sent: string[] = [];
    const dir = await home();
    const open = () => runtimeFor(dir, {
      allowLoopback: true, secretSource: secrets, ...extra,
      fetch: (async (input, init) => {
        sent.push(`${new URL(String(input)).origin} ${new Headers(init?.headers).get("authorization")}`);
        return new Response(JSON.stringify({ id: "order-a", workspaceId: "w", ownerAccountId: "a", assignedAccountIds: [], version: "v1" }), { headers: { "Content-Type": "application/json" } });
      }) as typeof fetch,
    });
    /** What a restarted Host would run: the saved settings and the same secrets. */
    const restarted = async () => {
      const again = open();
      again.init(await extra.settingsStore?.get(LOCAL_OWNER));
      return again;
    };
    const runtime = open();
    runtime.init();
    await runtime.enable();
    await runtime.setOrders({ endpoint: OLD, audience: "orders-api", credential: "old-key" });
    return { runtime, secrets, sent, restarted };
  }

  it("runs a setup, a clear and a rotation one after another", async () => {
    const { runtime } = await started();
    const setup = { endpoint: NEW, audience: "orders-api", credential: "new-key" };
    const [cleared, , rotated] = await Promise.all([runtime.clearOrders(), runtime.setOrders(setup), runtime.rotateSigningKey()]);
    expect(cleared.orders).toMatchObject({ configured: false, hasCredential: false, signingKey: null });
    expect(rotated.orders).toMatchObject({ configured: true, endpoint: NEW, hasCredential: true });
    const [, last] = await Promise.all([runtime.setOrders(setup), runtime.clearOrders()]);
    expect(last.orders).toEqual({ configured: false, endpoint: null, audience: null, hasCredential: false, signingKey: null });
  });

  it("never sends a new credential to the old address", async () => {
    const { runtime, secrets, sent } = await started();
    await runtime.testOrders("order-a");
    let changing = true;
    const calls: Array<Promise<unknown>> = [];
    const caller = (async () => {
      while (changing) {
        calls.push(runtime.testOrders("order-a"));
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    })();
    secrets.onWrite = () => new Promise((resolve) => setTimeout(resolve, 20));
    await runtime.setOrders({ endpoint: NEW, audience: "orders-api", credential: "new-key" });
    changing = false;
    await caller;
    await Promise.all(calls);
    await expect(runtime.testOrders("order-a")).resolves.toMatchObject({ ok: true });
    expect(new Set(sent)).toEqual(new Set([`${OLD} Bearer old-key`, `${NEW} Bearer new-key`]));
  });

  it("stops a call that read the new credential for the old address", async () => {
    const { runtime, secrets, sent } = await started();
    secrets.onCredentialRead = () => runtime.setOrders({ endpoint: NEW, audience: "orders-api", credential: "new-key" });
    await expect(runtime.testOrders("order-a")).resolves.toEqual({ ok: false, reason: "failed" });
    expect((await runtime.status()).orders.endpoint).toBe(NEW);
    expect(sent).toEqual([]);
  });

  it.each([
    ["the secrets cannot be stored", (secrets: SlowSecretSource) => { secrets.onWrite = () => { secrets.onWrite = undefined; throw new Error("timed out"); }; }, {}],
    ["the settings cannot be saved", () => { settings.fail = true; }, { settingsStore: undefined as never }],
  ])("keeps the old address with its own credential when %s", async (_label, breakIt, extra) => {
    settings.fail = false;
    const { runtime, secrets, sent } = await started("settingsStore" in extra ? { settingsStore: settings } : {});
    breakIt(secrets);
    await expect(runtime.setOrders({ endpoint: NEW, audience: "orders-api", credential: "new-key" })).rejects.toThrow();
    settings.fail = false;
    expect((await runtime.status()).orders.endpoint).toBe(OLD);
    await expect(runtime.testOrders("order-a")).resolves.toMatchObject({ ok: true });
    expect(new Set(sent)).toEqual(new Set([`${OLD} Bearer old-key`]));
  });

  it("makes no order call when a failed setup cannot be undone", async () => {
    const { runtime, secrets, sent, restarted } = await started();
    secrets.onWrite = async () => {
      // The undo lands nothing: the source keeps the new credential.
      await MemorySecretSource.prototype.setMany.call(secrets, LOCAL_OWNER, "identity", [{ name: "identity-orders-credential", value: "new-key" }]);
      throw new Error("gone");
    };
    await expect(runtime.setOrders({ endpoint: NEW, audience: "orders-api", credential: "new-key" })).rejects.toThrow();
    await runtime.testOrders("order-a");
    await runtime.disable();
    expect((await runtime.enable()).orders).toMatchObject({ configured: false, endpoint: null });
    await runtime.testOrders("order-a");
    await (await restarted()).testOrders("order-a");
    expect(sent).toEqual([]);
  });

  it("comes back with no order API when the Host stops between the credential and the address", async () => {
    const { runtime, secrets, sent, restarted } = await started();
    let after: ConsumerIdentityRuntime | undefined;
    secrets.onWrite = async () => { after = await restarted(); };
    await runtime.setOrders({ endpoint: NEW, audience: "orders-api", credential: "new-key" });
    await expect(after!.testOrders("order-a")).resolves.toEqual({ ok: false, reason: "not_configured" });
    expect(sent).toEqual([]);
  });

  it("puts the saved address back when a save lands but reports failure", async () => {
    const { runtime, sent, restarted } = await started({ settingsStore: settings });
    settings.failAfter = true;
    await expect(runtime.setOrders({ endpoint: NEW, audience: "orders-api", credential: "new-key" })).rejects.toThrow();
    settings.failAfter = false;
    await expect(runtime.testOrders("order-a")).resolves.toMatchObject({ ok: true });
    await expect((await restarted()).testOrders("order-a")).resolves.toMatchObject({ ok: true });
    expect(new Set(sent)).toEqual(new Set([`${OLD} Bearer old-key`]));
  });

  it("says the test failed, not that nothing is set up, while the credential alone is being replaced", async () => {
    const { runtime, secrets } = await started();
    let during: unknown;
    secrets.onWrite = async () => { during = await runtime.testOrders("order-a"); };
    await runtime.setOrders({ endpoint: OLD, audience: "orders-api", credential: "new-key" });
    expect(during).toEqual({ ok: false, reason: "failed" });
  });

  const settings = Object.assign(new MemoryIdentitySettingsStore(), { fail: false, failAfter: false });
  const put = settings.put.bind(settings);
  settings.put = async (owner, value) => { if (settings.fail) throw new Error("disk gone"); await put(owner, value); if (settings.failAfter && value.orders?.endpoint === NEW) throw new Error("timed out"); };
});

type Reply = { status: number; body: Record<string, any> };

async function call(runtime: ConsumerIdentityRuntime | undefined, method: string, target: string, payload?: unknown): Promise<Reply & { handled: boolean }> {
  const req = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]) as IncomingMessage;
  req.method = method;
  req.url = target;
  let reply: Reply = { status: 0, body: {} };
  const handled = await handleIdentitySetupRoutes(req, method, target, runtime, false, {} as ServerResponse, (_res, status, body) => {
    reply = { status, body: (body ?? {}) as Record<string, any> };
  });
  return { handled, ...reply };
}

describe("identity setup routes", () => {
  it("walks from off to a tested order API without exposing a secret", async () => {
    const orders = await fixture();
    const runtime = runtimeFor(await home(), { allowLoopback: true });
    runtime.init();
    expect((await call(runtime, "GET", "/api/identity/setup")).body).toMatchObject({ enabled: false, mode: "managed" });
    expect((await call(runtime, "POST", "/api/identity/setup/engine", { kind: "scope" })).body).toEqual({ code: "identity.setup_required" });
    expect((await call(runtime, "POST", "/api/identity/setup/enable")).body).toMatchObject({ enabled: true });
    expect((await call(runtime, "POST", "/api/identity/setup/engine/test")).body).toMatchObject({ ok: true });
    const saved = await call(runtime, "POST", "/api/identity/setup/orders", { endpoint: orders.url, audience: "orders-api", credential: CREDENTIAL });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain(CREDENTIAL);
    expect(JSON.stringify(saved.body)).not.toMatch(/"d"\s*:/);
    expect((await call(runtime, "POST", "/api/identity/setup/orders/test", { orderId: "order-a" })).body).toMatchObject({ ok: true, signingVerified: true });
    expect((await call(runtime, "POST", "/api/identity/setup/orders/signing-key")).status).toBe(200);
    expect((await call(runtime, "POST", "/api/identity/setup/orders/clear")).body.orders.configured).toBe(false);
    expect((await call(runtime, "POST", "/api/identity/setup/disable")).body).toMatchObject({ enabled: false });
  });

  it("rejects bad input with a code and nothing else", async () => {
    const runtime = runtimeFor(await home());
    runtime.init();
    await call(runtime, "POST", "/api/identity/setup/enable");
    for (const [target, payload] of [
      ["/api/identity/setup/engine", { kind: "magic" }],
      ["/api/identity/setup/engine", { kind: "cerbos" }],
      ["/api/identity/setup/orders", { endpoint: "https://x.example", audience: "" }],
      ["/api/identity/setup/orders", { endpoint: "https://x.example", audience: "a", credential: 5 }],
      ["/api/identity/setup/orders/test", { orderId: "" }],
    ] as const) {
      const reply = await call(runtime, "POST", target, payload);
      expect(reply.status).toBe(400);
      expect(reply.body).toEqual({ code: "identity.setup_required" });
    }
    expect((await call(runtime, "PUT", "/api/identity/setup/enable")).status).toBe(405);
  });

  it("leaves setup to the embedder when it supplied its own authorization", async () => {
    expect((await call(undefined, "GET", "/api/identity/setup")).body).toEqual({ mode: "embedded", enabled: false });
    const reply = await call(undefined, "POST", "/api/identity/setup/enable");
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({ code: "identity.managed_externally" });
    expect((await call(undefined, "GET", "/api/identity/connections")).handled).toBe(false);
  });
});
