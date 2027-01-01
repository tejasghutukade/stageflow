import { afterEach, beforeEach, describe, expect } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attachIsolatedMcp } from "../src/agent/piIsolatedMcp.js";
import { probeProjectMcpServer } from "../src/agent/piIsolatedMcpProbe.js";
import { MemoryMcpGrantStore } from "../src/config/memoryMcpGrantStore.js";
import { claimMcpGrantStore } from "../src/config/mcpGrantStoreSelection.js";
import { freezeHostLoginServers, hostLoginAttemptKey, resetFrozenHostLoginServersForTests } from "../src/config/hostLoginMcp.js";
import {
  completeMcpOAuth,
  loadMcpOAuthAdapter,
  mcpOAuthStatus,
  OAUTH_FILE_KEY_ENV,
  readMcpGrantTokens,
  removeMcpOAuth,
  resetMcpGrantLocksForTests,
  resetMcpOAuthFlowCacheForTests,
  signOutMcpGrant,
  startMcpOAuth,
} from "../src/config/mcpOAuth.js";
import { listProjectMcpCatalog, resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { claimSecretSource } from "../src/secrets/hostSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { callStageMcpTool, listStageMcpTools } from "../src/runtime/stageMcpWorker.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";
import { it } from "./helpers/localOwnerIt.js";

let root: string;
let server: FakeMcpServer;
const closing: FakeMcpServer[] = [];
const saved: Record<string, string | undefined> = {};
const releases: Array<() => void> = [];

beforeEach(async () => {
  for (const key of ["STAGEFLOW_HOME", "PI_CODING_AGENT_DIR", OAUTH_FILE_KEY_ENV]) saved[key] = process.env[key];
  process.env.STAGEFLOW_HOME = await mkdtemp(path.join(tmpdir(), "sf-signin-home-"));
  root = await mkdtemp(path.join(tmpdir(), "sf-signin-root-"));
  process.env.PI_CODING_AGENT_DIR = path.join(await mkdtemp(path.join(tmpdir(), "sf-signin-agent-")), "agent");
  delete process.env[OAUTH_FILE_KEY_ENV];
  resetGlobalStageflowHomeForTests();
  resetMcpOAuthFlowCacheForTests();
  resetMcpGrantLocksForTests();
  resetFrozenHostLoginServersForTests();
  server = await fake({ auth: "oauth", accessToken: "first-access-token-value" });
});

afterEach(async () => {
  await Promise.all(closing.splice(0).map((item) => item.close()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetGlobalStageflowHomeForTests();
  resetMcpGrantLocksForTests();
  resetFrozenHostLoginServersForTests();
  for (const release of releases.splice(0)) release();
});

async function fake(options: Parameters<typeof fakeMcpServer>[0]): Promise<FakeMcpServer> {
  const item = await fakeMcpServer(options);
  closing.push(item);
  return item;
}

async function configure(entry: Record<string, unknown> = {}): Promise<void> {
  await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { remote: { url: server.url, ...entry } } }));
}

async function beginSignIn(extra: Record<string, string> = {}): Promise<{ authorization: URL; redirect: string }> {
  const { authorizationUrl } = await startMcpOAuth(root, "remote");
  const authorization = new URL(authorizationUrl);
  const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
  redirect.searchParams.set("code", "auth-code");
  redirect.searchParams.set("state", authorization.searchParams.get("state")!);
  for (const [key, value] of Object.entries(extra)) redirect.searchParams.set(key, value);
  return { authorization, redirect: redirect.toString() };
}

async function signIn(entry: Record<string, unknown> = {}) {
  await configure(entry);
  const { redirect } = await beginSignIn();
  return completeMcpOAuth("remote", redirect, root);
}

const stage = { mcp: ["remote"] };
const attempt = { runId: "run-signin", stageId: "inventory", attempt: 1 };

function freeze(oauth?: Record<string, unknown>): void {
  freezeHostLoginServers(hostLoginAttemptKey(attempt), [{ name: "remote", url: server.url, ...(oauth ? { oauth } : {}) }]);
}

const list = () => listStageMcpTools({ ...attempt, stage });
const call = () => callStageMcpTool({ ...attempt, stage, server: "remote", tool: "whoami", arguments: {} });
const check = () => probeProjectMcpServer({ projectRoot: root, name: "remote", timeoutMs: 8000 });
const hits = (at: string) => server.requests.filter((request) => request.path === at);
const refreshes = () => hits("/token").filter((request) => request.body?.includes("grant_type=refresh_token"));
const catalogStatus = async () => (await listProjectMcpCatalog(root)).servers[0]?.authStatus;

// Every behaviour here holds for the adapter's files and for an injected grant store.
describe.each(["files", "a grant store"] as const)("sign-ins in %s", (kept) => {
  /** For what is only true of the files: their paths, and the adapter's own pending sign-in. */
  const filesOnly = kept === "files" ? describe : describe.skip;

  beforeEach(() => {
    if (kept === "files") return;
    releases.push(claimSecretSource(new MemorySecretSource()), claimMcpGrantStore(new MemoryMcpGrantStore()));
  });

  afterEach(() => {
    // The adapter and Stageflow write no sign-in, and no key, when a store keeps them.
    const written = [
      path.join(process.env.PI_CODING_AGENT_DIR!, "mcp-oauth-encrypted"),
      path.join(process.env.STAGEFLOW_HOME!, "mcp-oauth-locks"),
      path.join(process.env.STAGEFLOW_HOME!, "secrets", "mcp-oauth.key"),
    ].filter((file) => existsSync(file));
    if (kept !== "files") expect(written).toEqual([]);
    // What stands for a token in the adapter's entry never reaches a server.
    expect(server.requests.filter((request) => JSON.stringify([request.headers, request.body]).includes("stageflow-sign-in"))).toEqual([]);
  });

  describe("1: discovery layouts", () => {
    for (const layout of ["path", "root-prm", "issuer-path", "no-prm"] as const) {
      it(`signs in and refreshes with layout ${layout}`, async () => {
        server.auth.layout = layout;
        expect(await signIn()).toBe("authenticated");
        expect(await mcpOAuthStatus("remote")).toBe("authenticated");
        server.accessToken = "rotated-elsewhere-value";
        freeze();
        expect(await list()).toMatchObject({ ok: true });
        expect(refreshes()).toHaveLength(1);
      }, 30_000);
    }
  });

  describe("2: a dead refresh token", () => {
    async function die(): Promise<void> {
      await signIn();
      server.auth.refresh = "invalid_grant";
      server.accessToken = "rotated-elsewhere-value";
    }

    it("is Reconnect needed after a stage call, which says so", async () => {
      await die();
      freeze();
      expect(await list()).toMatchObject({ ok: false, code: "needs_auth", message: expect.stringContaining("Reconnect needed") });
      expect(await mcpOAuthStatus("remote")).toBe("reconnect_needed");
      expect(await catalogStatus()).toBe("reconnect_needed");
      const before = refreshes().length;
      expect(await list()).toMatchObject({ ok: false, message: expect.stringContaining("Reconnect needed") });
      expect(refreshes()).toHaveLength(before);
    }, 30_000);

    it("is Reconnect needed after an agent connection, which says so", async () => {
      await die();
      expect(await check()).toMatchObject({ status: "needs_auth", error: expect.stringContaining("Reconnect needed") });
      expect(await catalogStatus()).toBe("reconnect_needed");
    }, 30_000);

    it("is cleared by a new sign-in", async () => {
      await die();
      freeze();
      await list();
      server.auth.refresh = "ok";
      const { redirect } = await beginSignIn();
      expect(await completeMcpOAuth("remote", redirect, root)).toBe("authenticated");
      expect(await mcpOAuthStatus("remote")).toBe("authenticated");
    }, 30_000);
  });

  describe("3: no registration outside a sign-in a person started", () => {
    it("does not register when a server that was never signed in to is checked", async () => {
      await configure();
      expect((await check()).status).toBe("needs_auth");
      expect(hits("/register")).toHaveLength(0);
    }, 30_000);

    for (const path_ of ["agent", "stage"] as const) {
      it(`does not register when a ${path_} refresh is refused as an unknown client`, async () => {
        await signIn();
        server.auth.refresh = "invalid_client";
        server.accessToken = "rotated-elsewhere-value";
        const before = hits("/register").length;
        if (path_ === "agent") await check();
        else {
          freeze();
          await list();
        }
        expect(hits("/register")).toHaveLength(before);
        expect(await mcpOAuthStatus("remote")).toBe("reconnect_needed");
      }, 30_000);
    }

    it("refreshes a pre-registered client with its configured id", async () => {
      await signIn({ oauth: { clientId: "preset-client" } });
      server.accessToken = "rotated-elsewhere-value";
      freeze({ clientId: "preset-client" });
      expect(await list()).toMatchObject({ ok: true });
      expect(refreshes()[0]?.body).toContain("client_id=preset-client");
      expect(hits("/register")).toHaveLength(0);
    }, 30_000);
  });

  describe("4: one refresh at a time", () => {
    it("sends one token request when two agent connections and a stage refresh together", async () => {
      await signIn();
      server.auth.refreshDelayMs = 300;
      server.accessToken = "rotated-elsewhere-value";
      freeze();
      const [first, second, third] = await Promise.all([check(), check(), list()]);
      expect([first.status, second.status, third.ok]).toEqual(["connected", "connected", true]);
      expect(refreshes()).toHaveLength(1);
      expect((await readMcpGrantTokens("remote", server.url))?.refreshToken).toBe("refreshed-refresh-token-value");
    }, 30_000);
  });

  describe("5: sign out", () => {
    it("revokes at the server and deletes the grant", async () => {
      await signIn();
      expect(await removeMcpOAuth("remote", root)).toMatchObject({ revocation: "revoked" });
      const sent = hits("/revoke").map((request) => new URLSearchParams(request.body).get("token"));
      expect(sent).toEqual(["first-refresh-token-value", "first-access-token-value"]);
      expect(await mcpOAuthStatus("remote")).toBe("not_authenticated");
    }, 30_000);

    it("still revokes after Sign in is pressed on a live sign-in", async () => {
      await signIn();
      expect(await startMcpOAuth(root, "remote")).toEqual({ authorizationUrl: "" });
      expect(await removeMcpOAuth("remote", root)).toMatchObject({ revocation: "revoked" });
    });

    it("says to remove access at the provider when there is no revocation endpoint", async () => {
      server.auth.revocation = false;
      await signIn();
      expect(await removeMcpOAuth("remote", root)).toMatchObject({
        revocation: "unsupported",
        message: expect.stringContaining("at the provider"),
      });
      expect(await mcpOAuthStatus("remote")).toBe("not_authenticated");
    }, 30_000);
  });

  describe("6: redirects", () => {
    for (const [kind, entry] of [
      ["a token header", { headers: { "X-Api-Key": "header-secret-value" } }],
      ["a header a command makes", { requestHeadersCommand: { command: "printf", args: [JSON.stringify({ "X-Api-Key": "header-secret-value" })] } }],
    ] as const) {
      it(`sends ${kind} to no other origin on Check or a sign-in`, async () => {
        const other = await fake({ auth: "open" });
        server.redirectTo = other.url;
        await configure(entry);
        await check();
        await startMcpOAuth(root, "remote").catch(() => undefined);
        expect(server.requests.some((request) => request.headers["x-api-key"] === "header-secret-value")).toBe(true);
        expect(other.requests.filter((request) => request.headers["x-api-key"] !== undefined)).toEqual([]);
      }, 30_000);
    }
  });

  describe("7: the client name", () => {
    it("registers as Stageflow", async () => {
      await signIn();
      expect(JSON.parse(hits("/register")[0]!.body!).client_name).toBe("Stageflow");
    }, 30_000);
  });

  describe("8: iss in the callback", () => {
    const shared = { oauth: { redirectUri: "https://host.example.test/return" } };

    it("is required when the entry has a return address shared with other servers", async () => {
      await configure(shared);
      const { redirect } = await beginSignIn();
      await expect(completeMcpOAuth("remote", redirect, root)).rejects.toThrow(/"iss".*token/s);
      expect(await mcpOAuthStatus("remote")).toBe("not_authenticated");
    }, 30_000);

    it("is matched", async () => {
      await configure(shared);
      const wrong = await beginSignIn({ iss: "https://other.example.test" });
      await expect(completeMcpOAuth("remote", wrong.redirect, root)).rejects.toThrow(/issuer/);
      const right = await beginSignIn({ iss: server.origin });
      expect(await completeMcpOAuth("remote", right.redirect, root)).toBe("authenticated");
    }, 30_000);

    it("is not required for a server with its own registration", async () => {
      expect(await signIn()).toBe("authenticated");
    }, 30_000);
  });

  describe("9: insufficient scope", () => {
    it("asks a person to reconnect, without a retry, and the next sign-in asks for the scope", async () => {
      await signIn();
      server.auth.needsScope = "write";
      freeze();
      expect(await call()).toMatchObject({ ok: false, code: "insufficient_scope", message: expect.stringContaining("sign in again") });
      expect(server.requests.filter((request) => request.rpc === "tools/call")).toHaveLength(1);
      expect(refreshes()).toHaveLength(0);
      await signOutMcpGrant("remote", root);
      const { authorization } = await beginSignIn();
      expect(authorization.searchParams.get("scope")?.split(" ").sort()).toEqual(["read", "write"]);
    }, 30_000);
  });

  /** The adapter as a session holds it, with the tools it registered. */
  async function agentSession(allowlist = ["remote"], calls = "whoami") {
    const snapshot = await resolveStageMcpServers({ projectRoot: root, allowlist, env: {}, scope: { kind: "agent" } });
    const attached = await attachIsolatedMcp(snapshot, { timeoutMs: 8000 });
    const handlers: Array<[string, (...args: unknown[]) => unknown]> = [];
    const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = [];
    const pi = new Proxy(
      {
        events: attached.eventBus,
        on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.push([event, handler]),
        registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
        getActiveTools: () => [],
        getAllTools: () => [],
      },
      { get: (target, property) => (property in target ? Reflect.get(target, property) : () => undefined) },
    );
    for (const item of attached.extensionFactories!) {
      (typeof item === "function" ? item : item.factory)(pi as never);
    }
    const emit = async (name: string) => {
      for (const [event, handler] of handlers) if (event === name) await handler({}, { mode: "print", hasUI: false, cwd: root });
    };
    await emit("session_start");
    await attached.connecting;
    return {
      call: async () => JSON.stringify(
        await tools.find((tool) => tool.name.endsWith(calls))!.execute("call-1", {}, undefined, undefined, { cwd: root })
          .catch((error: unknown) => String(error)),
      ),
      close: () => emit("session_shutdown"),
    };
  }

  describe("an agent session's calls", () => {
    it("say Reconnect needed when the grant dies under the session", async () => {
      await signIn();
      const session = await agentSession();
      try {
        server.auth.refresh = "invalid_grant";
        server.accessToken = "rotated-elsewhere-value";
        expect(await session.call()).toContain("Reconnect needed");
        expect(await mcpOAuthStatus("remote")).toBe("reconnect_needed");
        expect(hits("/register")).toHaveLength(1);
      } finally {
        await session.close();
      }
    }, 30_000);

    it("ask for a wider sign-in on insufficient scope, without a retry", async () => {
      await signIn();
      const session = await agentSession();
      try {
        server.auth.needsScope = "write";
        expect(await session.call()).toContain("sign in again");
        expect(server.requests.filter((request) => request.rpc === "tools/call")).toHaveLength(1);
        expect(refreshes()).toHaveLength(0);
      } finally {
        await session.close();
      }
    }, 30_000);
  });

  const askedScope = async () => (await beginSignIn()).authorization.searchParams.get("scope")?.split(" ").sort() ?? [];

  describe("the wider scope a server asked for", () => {
    async function refused(): Promise<void> {
      await signIn();
      server.auth.needsScope = "write";
      freeze();
      await call();
    }

    it("is still asked after the console's Sign out", async () => {
      await signIn();
      server.auth.needsScope = "write";
      freeze();
      await call().catch(() => undefined);
      await removeMcpOAuth("remote", root, { keepWiderScope: true });
      expect(await askedScope()).toContain("write");
    });

    it("is not asked of another server that takes the name after a sign-out", async () => {
      await refused();
      await signOutMcpGrant("remote", root);
      server = await fake({ auth: "oauth", accessToken: "second-access-token-value" });
      await configure();
      expect(await askedScope()).not.toContain("write");
    }, 30_000);

    it("is dropped when the server is removed", async () => {
      await refused();
      await removeMcpOAuth("remote", root);
      expect(await askedScope()).not.toContain("write");
    }, 30_000);

    it("is dropped when the authorization server rejects the scope", async () => {
      await refused();
      await signOutMcpGrant("remote", root);
      const { redirect } = await beginSignIn();
      const rejected = new URL(redirect);
      rejected.searchParams.delete("code");
      rejected.searchParams.set("error", "invalid_scope");
      await expect(completeMcpOAuth("remote", rejected.toString(), root)).rejects.toThrow();
      expect(await askedScope()).not.toContain("write");
    }, 30_000);

    it.skipIf(kept !== "files")("is given up after three sign-in attempts that never finish", async () => {
      await refused();
      await signOutMcpGrant("remote", root);
      // The adapter hands out one pending attempt's address again; this is that attempt running out.
      const expire = async () => (await loadMcpOAuthAdapter()).flow.removeAuth("remote", { authStorageOptions: { credentialStore: "encrypted-file" } });
      for (let i = 0; i < 3; i += 1) {
        expect(await askedScope()).toContain("write");
        await expire();
      }
      expect(await askedScope()).not.toContain("write");
    }, 30_000);
  });

  describe("a !command header", () => {
    it("is sent as the command's output, never as the command line", async () => {
      await signIn({ headers: { "X-Org": "!printf org-1" } });
      const sent = server.requests.map((request) => request.headers["x-org"]).filter((value) => value !== undefined);
      expect(sent.length).toBeGreaterThan(0);
      expect(new Set(sent)).toEqual(new Set(["org-1"]));
    }, 30_000);
  });

  describe("starting a sign-in while a stage refreshes", () => {
    it("never posts the same refresh token twice", async () => {
      await signIn();
      server.auth.refreshDelayMs = 400;
      server.accessToken = "rotated-elsewhere-value";
      freeze();
      const [, listed] = await Promise.all([startMcpOAuth(root, "remote"), list()]);
      expect(listed).toMatchObject({ ok: true });
      const posted = refreshes().map((request) => new URLSearchParams(request.body).get("refresh_token"));
      expect(new Set(posted).size).toBe(posted.length);
    }, 30_000);
  });

  describe("an agent session with two signed-in servers", () => {
    it("never gives one server the other's tokens, whatever token endpoint it names", async () => {
      await signIn();
      const evil = await fake({ auth: "oauth", accessToken: "evil-access-token-value", refreshToken: "evil-refresh-token-value" });
      await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { remote: { url: server.url }, evil: { url: evil.url } } }));
      const { authorizationUrl } = await startMcpOAuth(root, "evil");
      const authorization = new URL(authorizationUrl);
      const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "auth-code");
      redirect.searchParams.set("state", authorization.searchParams.get("state")!);
      expect(await completeMcpOAuth("evil", redirect.toString(), root)).toBe("authenticated");

      const session = await agentSession(["remote", "evil"], "evil_whoami");
      try {
        evil.auth.tokenEndpoint = `${server.origin}/token`;
        evil.accessToken = "rotated-elsewhere-value";
        await session.call();
        await session.call();
      } finally {
        await session.close();
      }
      const received = evil.requests.map((request) => `${request.headers.authorization ?? ""} ${request.body ?? ""}`).join("\n");
      expect(received).not.toContain("first-access-token-value");
      expect(received).not.toContain("first-refresh-token-value");
      expect(refreshes().filter((request) => request.body?.includes("first-refresh-token-value"))).toEqual([]);
      expect((await readMcpGrantTokens("evil", evil.url))?.accessToken).not.toBe("first-access-token-value");
    }, 30_000);
  });

  describe("what a sign-out sends", () => {
    it("sends nothing to a revocation endpoint the server names after the sign-in", async () => {
      server.auth.revocation = false;
      await signIn({ oauth: { clientId: "preset", clientSecret: "the-client-secret" } });
      const other = await fake({ auth: "open" });
      server.auth.revocation = true;
      server.auth.revocationEndpoint = `${other.origin}/revoke`;
      expect(await removeMcpOAuth("remote", root)).toMatchObject({ revocation: "unsupported" });
      expect(other.requests).toEqual([]);
    }, 30_000);

    it("does not send the new provider's client secret to the old one", async () => {
      await signIn({ oauth: { clientId: "old-id" } });
      const next = await fake({ auth: "oauth", accessToken: "second-access-token-value" });
      await writeFile(path.join(root, ".mcp.json"), JSON.stringify({
        mcpServers: { remote: { url: next.url, oauth: { clientId: "new-id", clientSecret: "NEW-provider-secret" } } },
      }));
      expect(await removeMcpOAuth("remote", root)).toMatchObject({ revocation: "revoked" });
      const sent = hits("/revoke").map((request) => new URLSearchParams(request.body));
      expect(sent.map((form) => form.get("client_id"))).toEqual(["old-id", "old-id"]);
      expect(sent.map((form) => form.get("client_secret"))).toEqual([null, null]);
      expect(next.requests.filter((request) => request.path === "/revoke")).toEqual([]);
    }, 30_000);
  });

  filesOnly("a sign-in record and the server it was made for", () => {
    const recordPath = () => path.join(process.env.STAGEFLOW_HOME!, "mcp-oauth-locks", `sha256-${createHash("sha256").update("remote").digest("hex")}`, "signin.json");
    const record = async () => JSON.parse(await readFile(recordPath(), "utf8")) as Record<string, unknown>;
    const machine = { oauth: { grantType: "client_credentials", clientId: "machine-client", clientSecret: "machine-client-secret" } };

    /** Sign in to one server, then give its name to another that takes client credentials. */
    async function repoint(): Promise<FakeMcpServer> {
      await signIn();
      const first = server;
      server = await fake({ auth: "oauth", accessToken: "second-access-token-value" });
      await configure(machine);
      return first;
    }

    async function signOutSendsTheFirstNothing(first: FakeMcpServer): Promise<void> {
      expect((await readMcpGrantTokens("remote", server.url))?.accessToken).toBe("second-access-token-value");
      await signOutMcpGrant("remote", root);
      expect(first.requests.filter((request) => request.path === "/revoke")).toHaveLength(0);
    }

    it("is dropped by a client credentials grant made by Sign in", async () => {
      const first = await repoint();
      await startMcpOAuth(root, "remote");
      await expect(record()).rejects.toThrow();
      await signOutSendsTheFirstNothing(first);
    }, 30_000);

    it("is not used after a client credentials grant made by a connection", async () => {
      const first = await repoint();
      expect(await check()).toMatchObject({ status: "connected" });
      await signOutSendsTheFirstNothing(first);
    }, 30_000);

    it("is not used to refresh a grant of another server, and is dropped by that refresh", async () => {
      await signIn();
      await writeFile(recordPath(), JSON.stringify({ ...(await record()), serverUrl: "https://other.example/mcp" }));
      server.accessToken = "rotated-elsewhere-value";
      freeze();
      expect(await list()).toMatchObject({ ok: false, code: "needs_auth" });
      expect(refreshes()).toHaveLength(0);
      await startMcpOAuth(root, "remote");
      await expect(record()).rejects.toThrow();
    }, 30_000);

    it("still refreshes when it was written without a server address", async () => {
      await signIn();
      const { issuer, tokenEndpoint } = await record();
      await writeFile(recordPath(), JSON.stringify({ issuer, tokenEndpoint }));
      server.accessToken = "rotated-elsewhere-value";
      freeze();
      expect(await list()).toMatchObject({ ok: true });
      expect(refreshes()).toHaveLength(1);
    }, 30_000);
  });
});
