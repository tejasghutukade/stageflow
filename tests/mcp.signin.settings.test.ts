/** The Host's MCP sign-in settings, a client a user registered, and a token header of any name. */
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryMcpGrantStore } from "../src/config/memoryMcpGrantStore.js";
import { freezeHostLoginServers, hostLoginAttemptKey, resetFrozenHostLoginServersForTests } from "../src/config/hostLoginMcp.js";
import { resetMcpGrantLocksForTests, resetMcpOAuthFlowCacheForTests } from "../src/config/mcpOAuth.js";
import { partitionHostLogin, resolveStageMcpServersDetailed } from "../src/config/resolveStageMcpServers.js";
import { createHost, type CreateHostOptions, type StageflowHost } from "../src/host/index.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { callStageMcpTool } from "../src/runtime/stageMcpWorker.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { allowMcpTools } from "./helpers/allowMcpTools.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";

const HOME_ENV = [
  "STAGEFLOW_HOME", "STAGEFLOW_CREDENTIAL_HOME", "PI_CODING_AGENT_DIR", "PI_MCP_ADAPTER_OAUTH_FILE_KEY", "TMPDIR",
] as const;
const CIMD = "https://host.example/oauth/client.json";
const RETURN = "https://host.example/oauth/return";

let prior: Array<[string, string | undefined]> = [];
let home: string;
let root: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "sf-signin-settings-home-")));
  root = await realpath(await mkdtemp(path.join(tmpdir(), "sf-signin-settings-root-")));
  prior = HOME_ENV.map((name) => [name, process.env[name]]);
  process.env.STAGEFLOW_HOME = home;
  process.env.STAGEFLOW_CREDENTIAL_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  delete process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY;
  resetGlobalStageflowHomeForTests();
  resetMcpOAuthFlowCacheForTests();
  resetMcpGrantLocksForTests();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetFrozenHostLoginServersForTests();
  for (const [name, value] of prior) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetGlobalStageflowHomeForTests();
  await rm(home, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

async function fake(options: Parameters<typeof fakeMcpServer>[0] = { auth: "oauth", accessToken: "first-access-token-value" }) {
  const server = await fakeMcpServer(options);
  cleanups.push(server.close);
  return server;
}

const hits = (server: FakeMcpServer, at: string) => server.requests.filter((request) => request.path === at);

describe.each(["files", "a grant store"] as const)("MCP sign-in settings, sign-ins in %s", (kept) => {
  async function start(options: CreateHostOptions = {}) {
    const host = await createHost({
      rootDir: root,
      cwd: root,
      listen: { port: 0 },
      env: {},
      ...(kept === "files" ? {} : { secrets: new MemorySecretSource(), stores: { mcpGrants: new MemoryMcpGrantStore() } }),
      ...options,
    });
    cleanups.push(() => host.close());
    return host;
  }

  async function api(host: StageflowHost, method: string, route: string, body?: unknown) {
    const res = await fetch(`${host.url}${route}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  const save = async (host: StageflowHost, server: FakeMcpServer, config: Record<string, unknown> = {}) => {
    const put = await api(host, "PUT", "/api/project-mcp/remote", { config: { url: server.url, ...config } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    return put.body;
  };

  const begin = (host: StageflowHost) => api(host, "POST", "/api/project-mcp/remote/oauth/start");

  /** What the provider sends the browser back to. */
  function returned(authorizationUrl: string, extra: Record<string, string> = {}): string {
    const authorization = new URL(authorizationUrl);
    const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
    redirect.searchParams.set("code", "auth-code");
    redirect.searchParams.set("state", authorization.searchParams.get("state")!);
    for (const [key, value] of Object.entries(extra)) redirect.searchParams.set(key, value);
    return redirect.toString();
  }

  const complete = (host: StageflowHost, input: string) => api(host, "POST", "/api/project-mcp/remote/oauth/complete", { input });

  async function signIn(host: StageflowHost, extra: Record<string, string> = {}) {
    const started = await begin(host);
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const done = await complete(host, returned(started.body.authorizationUrl, extra));
    expect(done.body.status, JSON.stringify(done.body)).toBe("authenticated");
    return new URL(started.body.authorizationUrl);
  }

  /** A stage's first call with a rejected token, which makes the Host refresh. */
  async function stageCallAfterExpiry(server: FakeMcpServer) {
    const attempt = { runId: "run-settings", stageId: "inventory", attempt: 1 };
    const split = await runWithOwner(LOCAL_OWNER, async () => partitionHostLogin(await resolveStageMcpServersDetailed({
      projectRoot: root,
      allowlist: ["remote"],
      env: {},
      scope: { kind: "stage", secrets: [] },
    })));
    freezeHostLoginServers(hostLoginAttemptKey(attempt), split.hostLogin);
    // A server just added asks for each tool, and a stage cannot ask.
    await runWithOwner(LOCAL_OWNER, () => allowMcpTools("remote"));
    server.accessToken = "rotated-away-access-token";
    return runWithOwner(LOCAL_OWNER, () =>
      callStageMcpTool({ ...attempt, stage: { mcp: ["remote"] }, server: "remote", tool: "whoami", arguments: {} }));
  }

  it("returns to the loopback address and registers by itself with nothing set", async () => {
    const server = await fake();
    server.auth.clientMetadataDocuments = true;
    const host = await start();
    await save(host, server);
    const authorization = await signIn(host);
    const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
    expect([redirect.protocol, redirect.hostname, redirect.pathname]).toEqual(["http:", "localhost", "/callback"]);
    expect(authorization.searchParams.get("client_id")).toBe("fake-client");
    expect(hits(server, "/register")).toHaveLength(1);
  });

  it("presents the client id metadata document to a server that takes one, and returns to the public address", async () => {
    const server = await fake();
    server.auth.clientMetadataDocuments = true;
    const host = await start({ mcpSignIn: { returnAddress: RETURN, clientMetadataUrl: CIMD } });
    await save(host, server);
    const authorization = await signIn(host, { iss: server.origin });
    expect(authorization.searchParams.get("client_id")).toBe(CIMD);
    expect(authorization.searchParams.get("redirect_uri")).toBe(RETURN);
    expect((await api(host, "GET", "/api/project-mcp")).body.signInReturnAddress).toBe(RETURN);
    expect(hits(server, "/register")).toHaveLength(0);
    const exchange = new URLSearchParams(hits(server, "/token")[0]!.body);
    expect([exchange.get("client_id"), exchange.get("redirect_uri")]).toEqual([CIMD, RETURN]);

    expect(await stageCallAfterExpiry(server)).toMatchObject({ ok: true });
    const refresh = new URLSearchParams(hits(server, "/token").at(-1)!.body);
    expect([refresh.get("grant_type"), refresh.get("client_id")]).toEqual(["refresh_token", CIMD]);
    expect(hits(server, "/register")).toHaveLength(0);
  });

  it("refuses a return with no iss once the Host shares its identity", async () => {
    const server = await fake();
    const host = await start({ mcpSignIn: { returnAddress: RETURN } });
    await save(host, server);
    const started = await begin(host);
    const done = await complete(host, returned(started.body.authorizationUrl));
    expect(done.status).toBe(400);
    expect(done.body.error).toContain('no "iss"');
  });

  it("registers dynamically with a server that takes no metadata document", async () => {
    const server = await fake();
    const host = await start({ env: { STAGEFLOW_MCP_CLIENT_METADATA_URL: CIMD, STAGEFLOW_MCP_RETURN_ADDRESS: RETURN } });
    await save(host, server);
    const authorization = await signIn(host, { iss: server.origin });
    expect(authorization.searchParams.get("client_id")).toBe("fake-client");
    expect(JSON.parse(hits(server, "/register")[0]!.body!).redirect_uris).toEqual([RETURN]);
  });

  for (const registration of ["none", "rejected"] as const) {
    it(`asks for a client id when registration is ${registration}, then signs in with the typed one`, async () => {
      const server = await fake();
      server.auth.registration = registration;
      server.auth.clientMetadataDocuments = registration === "none";
      server.auth.authMethods = ["client_secret_post"];
      const host = await start();
      await save(host, server);
      const refused = await begin(host);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe("client_required");
      expect(refused.body.returnAddress).toMatch(/^http:\/\/localhost:\d+\/callback$/);

      const saved = await save(host, server, { oauth: { clientId: "typed-client", clientSecret: "typed-secret-value" } });
      expect(saved.secretsStored).toEqual(["REMOTE_CLIENT_SECRET"]);
      expect((await api(host, "GET", "/api/project-mcp/remote")).body.config.oauth).toEqual({
        clientId: "typed-client",
        clientSecret: "${REMOTE_CLIENT_SECRET}",
      });
      if (kept === "files") expect(await readFile(path.join(home, "mcp", ".mcp.json"), "utf8")).not.toContain("typed-secret-value");
      const before = hits(server, "/register").length;
      const authorization = await signIn(host);
      expect(authorization.searchParams.get("client_id")).toBe("typed-client");
      expect(hits(server, "/register")).toHaveLength(before);
      expect(new URLSearchParams(hits(server, "/token")[0]!.body).get("client_secret")).toBe("typed-secret-value");

      // The stage lists no secret: the Host sends the client's own.
      expect(await stageCallAfterExpiry(server)).toMatchObject({ ok: true });
      const refresh = hits(server, "/token").at(-1)!;
      expect(refresh.body).toContain("grant_type=refresh_token");
      expect(new URLSearchParams(refresh.body).get("client_secret")).toBe("typed-secret-value");
    });
  }

  it("asks no iss of a server that registered by itself because it takes no metadata document", async () => {
    const server = await fake();
    const host = await start({ mcpSignIn: { clientMetadataUrl: CIMD } });
    await save(host, server);
    const authorization = await signIn(host);
    expect(authorization.searchParams.get("client_id")).toBe("fake-client");
  });

  it("refuses a return with no iss from a server that was presented the metadata document", async () => {
    const server = await fake();
    server.auth.clientMetadataDocuments = true;
    const host = await start({ mcpSignIn: { clientMetadataUrl: CIMD } });
    await save(host, server);
    const started = await begin(host);
    expect(new URL(started.body.authorizationUrl).searchParams.get("client_id")).toBe(CIMD);
    const done = await complete(host, returned(started.body.authorizationUrl));
    expect(done.status).toBe(400);
    expect(done.body.error).toContain('no "iss"');
  });

  it("keeps an Authorization scheme of any name in the entry, so a replaced token still has it", async () => {
    const server = await fake({ auth: "header", name: "Authorization", value: "Key short-1" });
    const host = await start();
    const saved = await save(host, server, { headers: { Authorization: "Key short-1" } });
    expect(saved.secretsStored).toEqual(["REMOTE_TOKEN"]);
    expect((await api(host, "GET", "/api/project-mcp/remote")).body.config.headers).toEqual({ Authorization: "Key ${REMOTE_TOKEN}" });

    const rotated = await fake({ auth: "header", name: "Authorization", value: "Key short-2" });
    await save(host, rotated, { headers: { Authorization: "Key ${REMOTE_TOKEN}" } });
    expect((await api(host, "PUT", "/api/mcp-secrets/REMOTE_TOKEN", { value: "short-2" })).status).toBe(200);
    expect((await api(host, "POST", "/api/project-mcp/remote/probe")).body.status).toBe("connected");
    expect(rotated.requests.at(-1)!.headers.authorization).toBe("Key short-2");
  });

  it("sends a token under a header of any name, and a replaced one", async () => {
    const server = await fake({ auth: "header", name: "X-Acme", value: "Key short-1" });
    const host = await start();
    const put = await api(host, "PUT", "/api/project-mcp/remote", {
      config: { url: server.url, headers: { "X-Acme": "Key short-1" } },
      tokenHeader: "X-Acme",
    });
    expect(put.body.secretsStored).toEqual(["X_ACME"]);
    expect((await api(host, "GET", "/api/project-mcp/remote")).body.config.headers).toEqual({ "X-Acme": "Key ${X_ACME}" });
    expect((await api(host, "POST", "/api/project-mcp/remote/probe")).body.status).toBe("connected");

    const rotated = await fake({ auth: "header", name: "X-Acme", value: "Key short-2" });
    await save(host, rotated, { headers: { "X-Acme": "Key ${X_ACME}" } });
    expect((await api(host, "PUT", "/api/mcp-secrets/X_ACME", { value: "short-2" })).status).toBe(200);
    expect((await api(host, "POST", "/api/project-mcp/remote/probe")).body.status).toBe("connected");
    expect(rotated.requests.at(-1)!.headers["x-acme"]).toBe("Key short-2");
  });
});

describe("the sign-in settings of a Host", () => {
  for (const [name, mcpSignIn] of [
    ["a return address on another computer over http", { returnAddress: "http://host.example/return" }],
    ["a metadata address with no path", { clientMetadataUrl: "https://host.example/" }],
  ] as const) {
    it(`does not start with ${name}`, async () => {
      await expect(createHost({ rootDir: root, cwd: root, listen: { port: 0 }, env: {}, mcpSignIn })).rejects.toThrow(/MCP/);
    });
  }

  it("keeps an entry's own return address", async () => {
    const server = await fake();
    const host = await createHost({ rootDir: root, cwd: root, listen: { port: 0 }, env: {}, mcpSignIn: { returnAddress: RETURN } });
    cleanups.push(() => host.close());
    const own = "https://entry.example/return";
    await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { remote: { url: server.url, oauth: { redirectUri: own } } } }));
    const res = await fetch(`${host.url}/api/project-mcp/remote/oauth/start`, { method: "POST" });
    const { authorizationUrl } = (await res.json()) as { authorizationUrl: string };
    expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe(own);
  });
});
