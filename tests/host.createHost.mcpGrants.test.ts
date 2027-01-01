import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { MemoryMcpGrantStore } from "../src/config/memoryMcpGrantStore.js";
import { createHost, type StageflowHost } from "../src/host/index.js";
import type { OwnerScope } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";
import { ALICE, BOB, caller, memoryStores, onCleanup, project, resolveOwner, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";

const HOME_ENV = ["STAGEFLOW_HOME", "STAGEFLOW_CREDENTIAL_HOME", "PI_CODING_AGENT_DIR", "PI_MCP_ADAPTER_OAUTH_FILE_KEY"] as const;
let prior: Array<[string, string | undefined]> = [];
let home: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "sf-grants-home-")));
  prior = HOME_ENV.map((name) => [name, process.env[name]]);
  process.env.STAGEFLOW_HOME = home;
  process.env.STAGEFLOW_CREDENTIAL_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  delete process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY;
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  await runCleanups();
  for (const [name, value] of prior) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetGlobalStageflowHomeForTests();
  await rm(home, { recursive: true, force: true });
});

async function remote(): Promise<FakeMcpServer> {
  const server = await fakeMcpServer({ auth: "oauth", accessToken: "first-access-token-value" });
  onCleanup(server.close);
  return server;
}

async function shared() {
  const grants = new MemoryMcpGrantStore();
  const secrets = new MemorySecretSource();
  const config = new MemoryHostConfigStore();
  const root = await project("sf-grants-root-");
  const stores = { ...memoryStores(await scratch("sf-grants-ws-"), new MemoryAgentStore(), new MemoryTimerStore()), config, mcpGrants: grants };
  const start = () => startHost(root, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, secrets, stores });
  return { grants, secrets, config, root, start };
}

const oauth = (host: StageflowHost, owner: OwnerScope, action = "", body?: unknown) =>
  caller(host, owner)(body !== undefined || action === "/start" ? "POST" : "GET", `/api/project-mcp/remote/oauth${action}`, body);

async function add(host: StageflowHost, owner: OwnerScope, url: string): Promise<void> {
  expect((await caller(host, owner)("PUT", "/api/project-mcp/remote", { config: { url } })).status).toBe(200);
}

async function begin(host: StageflowHost, owner: OwnerScope): Promise<{ state: string; redirect: string }> {
  const started = await oauth(host, owner, "/start");
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const authorization = new URL(started.body.authorizationUrl);
  const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
  const state = authorization.searchParams.get("state")!;
  redirect.searchParams.set("code", "auth-code");
  redirect.searchParams.set("state", state);
  return { state, redirect: redirect.toString() };
}

const status = async (host: StageflowHost, owner: OwnerScope) => (await oauth(host, owner)).body.status;
const probe = async (host: StageflowHost, owner: OwnerScope) => (await caller(host, owner)("POST", "/api/project-mcp/remote/probe")).body;

/** Every file under the Host's home, to see that no sign-in or key was written there. */
const files = async () => (await readdir(home, { recursive: true })).filter((file) => !file.startsWith("cache") && /mcp-oauth|credentials\.json/.test(file));

describe("createHost with stores.mcpGrants", () => {
  it("needs a secret source for the key", async () => {
    const root = await project("sf-grants-root-");
    await expect(createHost({ rootDir: root, cwd: root, listen: { port: 0 }, stores: { mcpGrants: new MemoryMcpGrantStore() } }))
      .rejects.toThrow(/mcpGrants needs secrets/);
  });

  it("lets another owner than the Host's sign in with a client it registered, and nothing more", async () => {
    const server = await remote();
    server.auth.registration = "none";
    server.auth.authMethods = ["client_secret_post"];
    const { start } = await shared();
    const host = await start();
    await add(host, ALICE, server.url);
    expect((await oauth(host, ALICE, "/start")).body.code).toBe("client_required");

    const put = (config: Record<string, unknown>) => caller(host, ALICE)("PUT", "/api/project-mcp/remote", { config });
    for (const refused of [
      { clientId: "own-client", clientSecret: "!cat /etc/passwd" },
      { clientId: "$env:HOME" },
      { clientId: "own-client", redirectUri: "https://elsewhere.example/return" },
    ]) {
      expect((await put({ url: server.url, oauth: refused })).status).toBeGreaterThanOrEqual(400);
    }

    expect((await put({ url: server.url, oauth: { clientId: "own-client", clientSecret: "own-secret-value" } })).status).toBe(200);
    const { redirect } = await begin(host, ALICE);
    expect((await oauth(host, ALICE, "/complete", { input: redirect })).body.status).toBe("authenticated");
    const exchange = new URLSearchParams(server.requests.find((request) => request.path === "/token")!.body);
    expect([exchange.get("client_id"), exchange.get("client_secret")]).toEqual(["own-client", "own-secret-value"]);
  });

  it("keeps two owners' sign-ins to servers of the same name apart", async () => {
    const server = await remote();
    const { grants, start } = await shared();
    const host = await start();
    await add(host, ALICE, server.url);
    await add(host, BOB, server.url);

    const alice = await begin(host, ALICE);
    expect(await status(host, BOB)).toBe("not_authenticated");
    const stolen = await oauth(host, BOB, "/complete", { input: alice.redirect });
    expect([stolen.status, stolen.body.code]).toEqual([400, "flow_failed"]);

    const bob = await begin(host, BOB);
    expect(bob.state).not.toBe(alice.state);
    const crossed = await oauth(host, BOB, "/complete", { input: alice.redirect });
    expect([crossed.status, crossed.body.code]).toEqual([400, "flow_failed"]);
    expect(server.requests.filter((request) => request.path === "/token")).toHaveLength(0);

    expect((await oauth(host, ALICE, "/complete", { input: alice.redirect })).body.status).toBe("authenticated");
    expect(await status(host, ALICE)).toBe("authenticated");
    expect(await status(host, BOB)).toBe("not_authenticated");
    expect((await probe(host, BOB)).status).toBe("needs_auth");
    expect((await probe(host, ALICE)).status).toBe("connected");

    const text = (await grants.get(ALICE, "remote"))!;
    for (const secret of ["first-access-token-value", "first-refresh-token-value", "fake-client", server.url]) expect(text).not.toContain(secret);
    expect(await files()).toEqual([]);
  }, 60_000);

  it("keeps a sign-in, and a pending one, on a Host that starts on an empty disk", async () => {
    const server = await remote();
    const { start } = await shared();
    const first = await start();
    await add(first, ALICE, server.url);
    await add(first, BOB, server.url);
    await begin(first, ALICE).then(({ redirect }) => oauth(first, ALICE, "/complete", { input: redirect }));
    const pending = await begin(first, BOB);
    await first.close();
    for (const entry of await readdir(home)) await rm(path.join(home, entry), { recursive: true, force: true });
    delete process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY;
    resetGlobalStageflowHomeForTests();

    const second = await start();
    expect(await status(second, ALICE)).toBe("authenticated");
    expect((await probe(second, ALICE)).status).toBe("connected");
    expect((await oauth(second, BOB, "/complete", { input: pending.redirect })).body.status).toBe("authenticated");
    // A token that no longer works is refreshed from the stored grant.
    server.accessToken = "rotated-elsewhere-value";
    expect((await probe(second, ALICE)).status).toBe("connected");
    expect(await files()).toEqual([]);
  }, 60_000);

  it("never lists, hands out or deletes the encryption key as a console secret", async () => {
    const server = await remote();
    const { secrets, start } = await shared();
    const host = await start();
    await add(host, ALICE, server.url);
    await begin(host, ALICE);
    const [key] = await secrets.list(ALICE, "mcp");
    expect(key).toMatch(/^STAGEFLOW_MCP_GRANT_KEY_/);
    const listed = await caller(host, ALICE)("GET", "/api/mcp-secrets");
    expect(JSON.stringify(listed.body)).not.toContain("STAGEFLOW_MCP_GRANT_KEY");
    expect((await caller(host, ALICE)("DELETE", `/api/mcp-secrets/${key}`)).status).toBe(404);
    expect((await caller(host, ALICE)("PUT", `/api/mcp-secrets/${key}`, { value: "x" })).status).toBeGreaterThanOrEqual(400);
    expect(await secrets.list(ALICE, "mcp")).toEqual([key]);
  }, 30_000);

  it("lets each owner's runs and catalog see its own sign-in", async () => {
    const server = await remote();
    const { start } = await shared();
    const host = await start();
    const started: Array<[OwnerScope, number, unknown]> = [];
    for (const owner of [ALICE, BOB]) {
      await add(host, owner, server.url);
    }
    await begin(host, ALICE).then(({ redirect }) => oauth(host, ALICE, "/complete", { input: redirect }));
    for (const owner of [ALICE, BOB]) {
      const dir = await project("sf-grants-run-");
      await writeFile(path.join(dir, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
      for (const folder of ["pipelines", "tasks"]) await mkdir(path.join(dir, folder));
      await writeFile(path.join(dir, "pipelines", "use.pipeline.yaml"), "id: use\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Say hello.\n    mcp: [remote]\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n");
      await writeFile(path.join(dir, "tasks", "work.task.yaml"), "id: work\ngoal: Do the work.\n");
      expect((await caller(host, owner)("POST", "/api/projects", { project_root: dir })).status).toBe(200);
      const run = await caller(host, owner)("POST", "/api/runs", { pipeline: "pipelines/use.pipeline.yaml", task: "tasks/work.task.yaml", project_root: dir });
      started.push([owner, run.status, run.body.code]);
    }
    expect(started[0]![1], JSON.stringify(started)).toBeLessThan(300);
    expect(started[1]![1], JSON.stringify(started)).toBeGreaterThanOrEqual(400);
    const listed = async (owner: OwnerScope) =>
      (await caller(host, owner)("GET", "/api/project-mcp")).body.servers?.find((item: { name: string }) => item.name === "remote")?.authStatus;
    expect([await listed(ALICE), await listed(BOB)]).toEqual(["authenticated", "not_authenticated"]);
    // Let the accepted run end before its Host and folders go.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }, 60_000);

  it("drops the record when the server is removed", async () => {
    const server = await remote();
    const { grants, start } = await shared();
    const host = await start();
    await add(host, ALICE, server.url);
    await begin(host, ALICE).then(({ redirect }) => oauth(host, ALICE, "/complete", { input: redirect }));
    expect((await caller(host, ALICE)("DELETE", "/api/project-mcp/remote")).status).toBe(200);
    expect(await grants.get(ALICE, "remote")).toBeUndefined();
    expect(server.requests.filter((request) => request.path === "/revoke")).toHaveLength(2);
  }, 30_000);
});
