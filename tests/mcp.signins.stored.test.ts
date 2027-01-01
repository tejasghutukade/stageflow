/** What a grant store's sign-ins guarantee between callers, Hosts and owners. */
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachIsolatedMcp } from "../src/agent/piIsolatedMcp.js";
import { claimMcpGrantStore } from "../src/config/mcpGrantStoreSelection.js";
import { MemoryMcpGrantStore } from "../src/config/memoryMcpGrantStore.js";
import {
  completeMcpOAuth,
  mcpStoredGrantStatus,
  readMcpGrantTokens,
  refreshStoredMcpGrant,
  removeMcpOAuth,
  startMcpOAuth,
} from "../src/config/mcpOAuth.js";
import { resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { runWithOwner } from "../src/owner/context.js";
import { ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { serveStageMcpCall } from "../src/runtime/stageMcpHost.js";
import { claimSecretSource } from "../src/secrets/hostSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import type { SecretSource } from "../src/secrets/secretSource.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";

const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");

let grants: MemoryMcpGrantStore;
let secrets: MemorySecretSource;
/** Set by a test to make the secret source fail. */
let sourceDown: boolean;
let server: FakeMcpServer;
let root: string;
let home: string;
let priorHome: string | undefined;
const releases: Array<() => void> = [];

beforeEach(async () => {
  priorHome = process.env.STAGEFLOW_HOME;
  home = await mkdtemp(path.join(tmpdir(), "sf-stored-home-"));
  process.env.STAGEFLOW_HOME = home;
  resetGlobalStageflowHomeForTests();
  root = await mkdtemp(path.join(tmpdir(), "sf-stored-root-"));
  grants = new MemoryMcpGrantStore();
  secrets = new MemorySecretSource();
  sourceDown = false;
  const source = new Proxy(secrets, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (sourceDown) throw new Error("source down: postgres://user:pw@host");
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as SecretSource;
  releases.push(claimSecretSource(source), claimMcpGrantStore(grants));
  server = await fakeMcpServer({ auth: "oauth", accessToken: "first-access-token-value" });
  await configure();
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
  for (const release of releases.splice(0)) release();
  if (priorHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = priorHome;
  resetGlobalStageflowHomeForTests();
});

const configure = (entry: Record<string, unknown> = {}) =>
  writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { remote: { url: server.url, ...entry } } }));

const as = <T>(owner: OwnerScope, run: () => Promise<T>) => runWithOwner(owner, run);
const start = (owner = ALICE) => as(owner, () => startMcpOAuth(root, "remote"));
const complete = (input: string, owner = ALICE) => as(owner, () => completeMcpOAuth("remote", input, root));
const status = (owner = ALICE) => as(owner, () => mcpStoredGrantStatus("remote", server.url));
const token = (owner = ALICE) => as(owner, async () => (await readMcpGrantTokens("remote", server.url))?.accessToken);
const refresh = (rejected = "first-access-token-value") => as(ALICE, () => refreshStoredMcpGrant({ name: "remote", url: server.url }, rejected));
const signOut = () => as(ALICE, () => removeMcpOAuth("remote", root));
const hits = (at: string) => server.requests.filter((request) => request.path === at);
const sent = (at: string) => hits(at).map((request) => new URLSearchParams(request.body));

function callback(authorizationUrl: string): string {
  const authorization = new URL(authorizationUrl);
  const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
  redirect.searchParams.set("code", "auth-code");
  redirect.searchParams.set("state", authorization.searchParams.get("state")!);
  return redirect.toString();
}

const signIn = async (owner = ALICE) => complete(callback((await start(owner)).authorizationUrl), owner);

describe("a pending sign-in", () => {
  it("is handed out again while it waits", async () => {
    const [first, second] = await Promise.all([start(), start()]);
    expect(second).toEqual(first);
    expect(await start()).toEqual(first);
  });

  it("is used once", async () => {
    const redirect = callback((await start()).authorizationUrl);
    const both = await Promise.allSettled([complete(redirect), complete(redirect)]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(complete(redirect)).rejects.toMatchObject({ code: "flow_failed" });
    expect(hits("/token")).toHaveLength(1);
  });

  it("runs out after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const first = (await start()).authorizationUrl;
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    await expect(complete(callback(first))).rejects.toThrow(/ran out of time/);
    expect(hits("/token")).toHaveLength(0);
    expect((await start()).authorizationUrl).not.toBe(first);
  });

  it("survives a paste with another state", async () => {
    const redirect = callback((await start()).authorizationUrl);
    const wrong = new URL(redirect);
    wrong.searchParams.set("state", "someone-elses");
    await expect(complete(wrong.toString())).rejects.toThrow(/state/);
    expect(await complete(redirect)).toBe("authenticated");
  });

  it("sends the code with the verifier of its own start", async () => {
    await signIn();
    const form = sent("/token")[0]!;
    expect([form.get("grant_type"), form.get("code"), form.get("client_id")]).toEqual(["authorization_code", "auth-code", "fake-client"]);
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
  });
});

describe("a refresh", () => {
  it("is sent once by any number of callers", async () => {
    await signIn();
    server.auth.refreshDelayMs = 200;
    expect(await Promise.all([refresh(), refresh(), refresh()])).toEqual(["ok", "ok", "ok"]);
    expect(sent("/token").filter((form) => form.get("grant_type") === "refresh_token")).toHaveLength(1);
    expect(await token()).toBe("refreshed-access-token-value");
  });

  it("keeps the rotated token when saving it fails once", async () => {
    await signIn();
    const put = grants.put.bind(grants);
    let writes = 0;
    // The first write takes the lease; the second saves what was issued.
    vi.spyOn(grants, "put").mockImplementation(async (...args) => {
      if ((writes += 1) === 2) throw new Error("store unavailable");
      return put(...args);
    });
    expect(await refresh()).toBe("ok");
    expect(await token()).toBe("refreshed-access-token-value");
    expect(sent("/token").filter((form) => form.get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  it("does not undo a sign-out, and what it was issued is revoked", async () => {
    await signIn();
    server.auth.refreshDelayMs = 300;
    const refreshing = refresh();
    await vi.waitFor(() => expect(hits("/token")).toHaveLength(2));
    await signOut();
    expect(await refreshing).toBe("needs_auth");
    expect(await grants.get(ALICE, "remote")).toBeUndefined();
    expect(sent("/revoke").map((form) => form.get("token"))).toContain("refreshed-refresh-token-value");
  });

  it("keeps the grant when the authorization server cannot be reached", async () => {
    await signIn();
    server.auth.tokenEndpoint = `${server.origin}/token`;
    const url = server.url;
    await server.close();
    expect(await as(ALICE, () => refreshStoredMcpGrant({ name: "remote", url }, "first-access-token-value"))).toBe("connect_failed");
    expect(await token()).toBe("first-access-token-value");
    server = await fakeMcpServer({ auth: "open" });
  });

  it("is not sent to a token endpoint the server names after the sign-in", async () => {
    await signIn();
    server.auth.tokenEndpoint = `${server.origin}/elsewhere`;
    expect(await refresh()).toBe("needs_auth");
    expect(hits("/elsewhere")).toHaveLength(0);
    expect(hits("/token")).toHaveLength(1);
  });
});

describe("signing in again while a refresh runs", () => {
  it("waits for it", async () => {
    await signIn();
    // A new pending sign-in is offered only once the stored grant cannot be refreshed.
    server.auth.refresh = "invalid_request";
    const redirect = callback((await start()).authorizationUrl);
    server.auth.refresh = "ok";
    server.auth.refreshDelayMs = 300;
    const refreshing = refresh(await token());
    await vi.waitFor(() => expect(sent("/token").filter((form) => form.get("grant_type") === "refresh_token")).toHaveLength(2));
    const completing = complete(redirect);
    expect([await refreshing, await completing]).toEqual(["ok", "authenticated"]);
  });
});

describe("a stage call of another owner", () => {
  it("uses that owner's sign-in and refreshes it", async () => {
    await signIn();
    const frozen = [{ name: "remote", url: server.url }];
    const call = (owner: OwnerScope) => as(owner, () =>
      serveStageMcpCall({ frozen, stage: { mcp: ["remote"] }, server: "remote", tool: "whoami", arguments: {}, signal: new AbortController().signal }));
    expect(await call(BOB)).toMatchObject({ ok: false, code: "needs_auth" });
    server.accessToken = "rotated-elsewhere-value";
    const answered = await call(ALICE);
    expect(answered).toMatchObject({ ok: true });
    expect(JSON.stringify(answered)).not.toContain("refreshed-access-token-value");
    expect(await token()).toBe("refreshed-access-token-value");
  });
});

describe("a sign-out while a code is exchanged", () => {
  it("wins", async () => {
    const redirect = callback((await start()).authorizationUrl);
    server.auth.exchangeDelayMs = 300;
    const completing = complete(redirect);
    await vi.waitFor(() => expect(hits("/token")).toHaveLength(1));
    await signOut();
    expect(await completing).toBe("not_authenticated");
    expect(await status()).toBe("not_authenticated");
    expect(sent("/revoke").map((form) => form.get("token"))).toContain("first-refresh-token-value");
  });
});

describe("a record that cannot be opened", () => {
  it("is not taken for signed out, and a new sign-in replaces it when its key is gone", async () => {
    await signIn();
    const [key] = await secrets.list(ALICE, "mcp");
    await secrets.delete(ALICE, "mcp", key!);
    expect(await status()).toBe("unavailable");
    await expect(token()).rejects.toThrow(/key/);
    expect(await signIn()).toBe("authenticated");
    expect(await status()).toBe("authenticated");
  });

  it("is left alone while the secret source fails, and its error says nothing of the source", async () => {
    await signIn();
    const before = await grants.get(ALICE, "remote");
    sourceDown = true;
    expect(await status()).toBe("unavailable");
    for (const run of [() => start(), () => signOut(), () => token()]) {
      const error = await run().then(() => undefined, (thrown: Error) => thrown);
      expect(error?.message).toMatch(/secret source/);
      expect(error?.message).not.toContain("postgres");
    }
    expect(await grants.get(ALICE, "remote")).toBe(before);
  });

  it("is one moved to another owner or server", async () => {
    await signIn();
    const text = (await grants.get(ALICE, "remote"))!;
    for (const name of await secrets.list(ALICE, "mcp")) await secrets.set(BOB, "mcp", name, (await secrets.get(ALICE, "mcp", name))!);
    await grants.put(BOB, "remote", text, { expected: undefined });
    expect(await status(BOB)).toBe("unavailable");
    await grants.put(ALICE, "other", text, { expected: undefined });
    expect(await as(ALICE, () => mcpStoredGrantStatus("other", server.url))).toBe("unavailable");
  });
});

describe("a record and its server", () => {
  it("is not used for another URL under the same name", async () => {
    await signIn();
    const elsewhere = `${server.origin}/other`;
    await as(ALICE, async () => {
      expect(await readMcpGrantTokens("remote", elsewhere)).toBeUndefined();
      expect(await mcpStoredGrantStatus("remote", elsewhere)).toBe("not_authenticated");
    });
  });
});

describe("a client credentials server", () => {
  const oauth = { grantType: "client_credentials", clientId: "machine-client", clientSecret: "machine-client-secret" };

  it("signs in with no browser and gets a new token when one is refused", async () => {
    await configure({ oauth });
    expect(await start()).toEqual({ authorizationUrl: "" });
    expect(await status()).toBe("authenticated");
    server.accessToken = "rotated-elsewhere-value";
    expect(await as(ALICE, () => refreshStoredMcpGrant({ name: "remote", url: server.url, oauth }, "first-access-token-value"))).toBe("ok");
    expect(await token()).toBe("rotated-elsewhere-value");
    expect(sent("/token").map((form) => form.get("grant_type"))).toEqual(["client_credentials", "client_credentials"]);
    expect(hits("/register")).toHaveLength(0);
    expect(await grants.get(ALICE, "remote")).not.toContain("machine-client-secret");
  });
});

describe("an agent session", () => {
  it("sends the owner's token, gives the adapter none and reports what was sent", async () => {
    await signIn();
    const snapshot = await as(ALICE, () => resolveStageMcpServers({ projectRoot: root, allowlist: ["remote"], env: {}, scope: { kind: "agent" } }));
    const attached = await attachIsolatedMcp(snapshot, { owner: ALICE, timeoutMs: 8000 });
    const handlers: Array<[string, (...args: unknown[]) => unknown]> = [];
    const pi = new Proxy(
      {
        events: attached.eventBus,
        on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.push([event, handler]),
        registerTool: () => {},
        getActiveTools: () => [],
        getAllTools: () => [],
      },
      { get: (target, property) => (property in target ? Reflect.get(target, property) : () => undefined) },
    );
    for (const item of attached.extensionFactories!) (typeof item === "function" ? item : item.factory)(pi as never);
    const emit = async (name: string) => {
      for (const [event, handler] of handlers) if (event === name) await handler({}, { mode: "print", hasUI: false, cwd: root });
    };
    await emit("session_start");
    await attached.connecting;
    await emit("session_shutdown");
    expect(server.requests.some((request) => request.headers.authorization === "Bearer first-access-token-value")).toBe(true);
    expect([...attached.sent!]).toContain("first-access-token-value");
    for (const file of await readdir(home, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const written = await readFile(path.join(file.parentPath, file.name), "utf8");
      expect(written, file.name).not.toContain("first-access-token-value");
      expect(written, file.name).not.toContain("first-refresh-token-value");
    }
  }, 30_000);
});
