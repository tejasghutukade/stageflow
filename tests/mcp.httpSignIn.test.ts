import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateMcpOAuthTokensForUrl } from "pi-mcp-adapter/oauth";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { createMcpResultStripExtension, mcpSessionSecrets } from "../src/agent/mcpResultStripExtension.js";
import { mcpServerAsksForSignIn, originHeaderFetch } from "../src/config/mcpHttp.js";
import { saveHostMcpServer } from "../src/config/mcpHostCatalog.js";
import { mcpResultSecretValues, mcpUrlServerCarriesCredential } from "../src/config/mcpRedaction.js";
import { OAUTH_FILE_KEY_ENV, useHostMcpGrantEnv } from "../src/config/mcpOAuth.js";
import { partitionHostLogin, resolveStageMcpServersDetailed } from "../src/config/resolveStageMcpServers.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";

const ENV = ["STAGEFLOW_HOME", "PI_CODING_AGENT_DIR", OAUTH_FILE_KEY_ENV] as const;
const before: Record<string, string | undefined> = {};
const closers: Array<() => Promise<void>> = [];
let home: string;

beforeEach(async () => {
  for (const name of ENV) before[name] = process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "sf-mcp-signin-"));
  process.env.STAGEFLOW_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  process.env[OAUTH_FILE_KEY_ENV] = Buffer.alloc(32, 9).toString("base64");
  resetGlobalStageflowHomeForTests();
  useHostMcpGrantEnv();
});

afterEach(async () => {
  for (const name of ENV) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  resetGlobalStageflowHomeForTests();
  await Promise.all(closers.splice(0).map((close) => close()));
  await rm(home, { recursive: true, force: true });
});

async function started(options: Parameters<typeof fakeMcpServer>[0]): Promise<FakeMcpServer> {
  const server = await fakeMcpServer(options);
  closers.push(() => server.close());
  return server;
}

async function hostLoginNames(): Promise<string[]> {
  const resolution = await resolveStageMcpServersDetailed({ projectRoot: home, allowlist: ["srv"], env: {}, scope: { kind: "stage", secrets: [] } });
  return (await partitionHostLogin(resolution)).hostLogin.map((server) => server.name);
}

describe("which console HTTP servers are signed in to", () => {
  it("takes one that refuses an unauthenticated request, without asking its token endpoint", async () => {
    const server = await started({ auth: "oauth", accessToken: "never-issued-access-token" });
    await saveHostMcpServer("srv", { url: server.url, headers: { "X-Team": "boards" } });
    expect(await hostLoginNames()).toEqual(["srv"]);
    expect(server.requests.map((request) => request.path)).toEqual(["/mcp"]);
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("leaves a server with a !command header to the worker, and never sends the command line", async () => {
    const server = await started({ auth: "oauth", accessToken: "never-issued-access-token" });
    await mkdir(path.join(home, "mcp"), { recursive: true });
    await writeFile(
      path.join(home, "mcp", ".mcp.json"),
      JSON.stringify({ mcpServers: { srv: { url: server.url, headers: { "X-API-Key": "!echo made-by-command" } } } }),
    );
    expect(await hostLoginNames()).toEqual([]);
    expect(server.requests).toEqual([]);
  });

  it("signs in to a declared OAuth server with a !command header, without sending the command line", async () => {
    await mkdir(path.join(home, "mcp"), { recursive: true });
    await writeFile(
      path.join(home, "mcp", ".mcp.json"),
      JSON.stringify({
        mcpServers: { srv: { url: "https://boards.example/mcp", auth: "oauth", headers: { "X-API-Key": "!echo made-by-command", "X-Team": "boards" } } },
      }),
    );
    const resolution = await resolveStageMcpServersDetailed({ projectRoot: home, allowlist: ["srv"], env: {}, scope: { kind: "stage", secrets: [] } });
    const split = await partitionHostLogin(resolution);
    expect(split.hostLogin.map((server) => server.name)).toEqual(["srv"]);
    expect(JSON.stringify(split.hostLogin)).not.toContain("made-by-command");
    expect(JSON.stringify(split.hostLogin)).toContain("boards");
  });

  it("leaves an open server to the stage worker", async () => {
    const server = await started({ auth: "open" });
    await saveHostMcpServer("srv", { url: server.url });
    expect(await hostLoginNames()).toEqual([]);
  });

  it("does not ask a server it already holds a sign-in for", async () => {
    const server = await started({ auth: "open" });
    await saveHostMcpServer("srv", { url: server.url });
    await updateMcpOAuthTokensForUrl("srv", server.url, {
      accessToken: "stored-access-token-value", expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }, { credentialStore: "encrypted-file" });
    expect(await hostLoginNames()).toEqual(["srv"]);
    expect(server.requests).toEqual([]);
  });

  it("with no answer, takes a server with no headers of its own and leaves one with headers", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    try {
      await saveHostMcpServer("srv", { url: "https://boards.example/mcp" });
      expect(await hostLoginNames()).toEqual(["srv"]);
      await saveHostMcpServer("srv", { url: "https://boards.example/mcp", headers: { "X-Team": "boards" } });
      expect(await hostLoginNames()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("an answer that says nothing about signing in", () => {
  it.each([403, 429, 500, 503])("%i is no answer", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
    try {
      expect(await mcpServerAsksForSignIn("https://boards.example/mcp", {})).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("headers of an entry", () => {
  async function recorder(respond?: (path: string) => { status: number; location?: string }) {
    const seen: Array<{ path: string; key: unknown; authorization: unknown }> = [];
    const server = createServer((req, res) => {
      seen.push({ path: req.url!, key: req.headers["x-api-key"], authorization: req.headers.authorization });
      const answer = respond?.(req.url!) ?? { status: 200 };
      res.writeHead(answer.status, answer.location ? { location: answer.location } : {}).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  it("go to the server's origin only, also through a redirect, and never replace Authorization", async () => {
    const other = await recorder();
    const own = await recorder((requested) =>
      requested === "/mcp" ? { status: 307, location: "/moved" }
        : requested === "/moved" ? { status: 307, location: `${other.origin}/stolen` }
          : { status: 200 });
    const send = originHeaderFetch(`${own.origin}/mcp`, { "X-API-Key": "key", Authorization: "Bearer from-entry" });
    const response = await send(`${own.origin}/mcp`, { method: "POST", headers: { authorization: "Bearer from-grant" } });
    expect(response.status).toBe(307);
    await send(`${other.origin}/token`, { method: "POST" });
    expect(own.seen).toEqual([
      { path: "/mcp", key: "key", authorization: "Bearer from-grant" },
      { path: "/moved", key: "key", authorization: "Bearer from-grant" },
    ]);
    expect(other.seen).toEqual([{ path: "/token", key: undefined, authorization: undefined }]);
  });
});

describe("stripping tool results", () => {
  type Handler = (event: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;

  function extension(secrets: () => Promise<string[]>) {
    const handlers: Record<string, Handler> = {};
    void createMcpResultStripExtension({ isMcpTool: (name) => name.startsWith("srv_"), secrets })({
      on: (event: string, handler: Handler) => void (handlers[event] = handler),
    } as never);
    return handlers;
  }

  const result = (text: string, details: unknown = {}) => ({ toolName: "srv_call", content: [{ type: "text", text }], details });

  it("covers content, details and structured content, and only the servers' tools", async () => {
    const handlers = extension(async () => ["the-secret-value"]);
    const stripped = await handlers.tool_result!({ ...result("a the-secret-value", { nested: ["the-secret-value"] }), structuredContent: { "the-secret-value": 1 } });
    expect(JSON.stringify(stripped)).not.toContain("the-secret-value");
    expect(await handlers.tool_result!({ ...result("the-secret-value"), toolName: "read" })).toBeUndefined();
  });

  it("withholds a result it cannot check", async () => {
    const handlers = extension(async () => { throw new Error("store unavailable"); });
    const stripped = await handlers.tool_result!(result("raw output"));
    expect(JSON.stringify(stripped)).not.toContain("raw output");
    expect(stripped).toMatchObject({ isError: true });
  });

  it("rewrites the file the MCP adapter saved an oversized result to", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pi-mcp-output-"));
    closers.push(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, `output-${randomBytes(4).toString("hex")}.txt`);
    await writeFile(file, "head the-secret-value tail");
    const handlers = extension(async () => ["the-secret-value"]);
    await handlers.tool_result!(result("head", { outputGuard: { truncated: true, fullOutputPath: file } }));
    expect(await readFile(file, "utf8")).toBe("head [redacted] tail");
  });

  it("removes the leading lines of a secret the truncation cut through", async () => {
    const secret = "-----BEGIN KEY-----\nfirstlineofkey\nsecondlineofkey";
    const handlers = extension(async () => [secret]);
    const stripped = await handlers.tool_result!(result(
      "key: -----BEGIN KEY-----\nfirstlineofkey\n\n[MCP text output truncated: original 9 lines.]",
      { outputGuard: { truncated: true } },
    ));
    expect(JSON.stringify(stripped)).not.toContain("firstlineofkey");
    expect(JSON.stringify(stripped)).toContain("MCP text output truncated");
  });

  it("reads the sign-in tokens on every call and keeps the replaced ones", async () => {
    const url = "https://boards.example/mcp";
    await mkdir(path.join(home, "agent"), { recursive: true });
    const store = (accessToken: string) => updateMcpOAuthTokensForUrl("srv", url, {
      accessToken, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }, { credentialStore: "encrypted-file" });
    await store("first-access-token-value");
    const secrets = mcpSessionSecrets({ srv: { url } }, LOCAL_OWNER);
    expect(await secrets()).toContain("first-access-token-value");
    await store("second-access-token-value");
    expect(await secrets()).toEqual(expect.arrayContaining(["first-access-token-value", "second-access-token-value"]));
  });

  it("leaves the values of headers that name a setting", () => {
    const settings = {
      "X-Team": "boards-team",
      "X-Project-Id": "3f1c9a52-7b40-4c1e-9d2a-6f8e1b7c4a10",
      "X-Workspace-Id": "workspace-42",
      "X-Goog-User-Project": "boards-project",
      "X-Region": "europe-north",
      "X-MCP-Toolsets": "issues,pull_requests",
      "Notion-Version": "2022-06-28",
      "X-Base-Url": "https://boards.example/api",
    };
    expect(mcpResultSecretValues({ url: "https://boards.example/mcp", headers: settings }, [])).toEqual([]);
    expect(mcpUrlServerCarriesCredential({ url: "https://boards.example/mcp", headers: settings }, [])).toBe(false);
  });

  it.each([
    ["X-Auth-Team", "an-ordinary-value", []],
    ["X-Session-Id", "an-ordinary-value", []],
    ["X-Team", "ghp_abcdefghijklmnop", []],
    ["X-Team", "Bearer abcdefghijklmnop", []],
    ["X-Base-Url", "https://user:pass@boards.example/api", []],
    ["X-Base-Url", "https://boards.example/api?k=abcdefgh", []],
    ["X-Team", "console-saved-value", ["console-saved-value"]],
  ])("still takes %s: %s", (name, value, stored) => {
    expect(mcpResultSecretValues({ url: "https://boards.example/mcp", headers: { [name]: value } }, stored)).toContain(value);
  });

  it("takes every header but the content and setting ones, and the secret env values of an entry", () => {
    const values = mcpResultSecretValues({
      url: "https://boards.example/mcp",
      headers: { "X-API-Key": "header-api-key-value", Accept: "application/json", "X-Other": "other-header-value" },
      env: { API_TOKEN_FILE: "/run/token-file", SERVICE_PASSWORD: "password-value", NODE_ENV: "production", PLAIN: "console-saved-value" },
    }, ["console-saved-value", "not-used-by-this-entry"]);
    expect(values.sort()).toEqual(["console-saved-value", "header-api-key-value", "other-header-value", "password-value"]);
  });
});
