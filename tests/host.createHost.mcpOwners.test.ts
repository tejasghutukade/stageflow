import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { updateMcpOAuthTokensForUrl } from "pi-mcp-adapter/oauth";
import { formatToolName } from "pi-mcp-adapter/types";
import { afterEach, describe, expect, it } from "vitest";
import { createPiStagePort } from "../src/agent/resolveStagePort.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import type { StageflowHost } from "../src/host/index.js";
import { useHostMcpGrantEnv } from "../src/config/mcpOAuth.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { ownerSecretsDirName } from "../src/secrets/fileSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, BOB, caller, HOST_OWNER, mcpAs, onCleanup, poll, project, resolveOwner, runCleanups, startHost, stubModelAccess } from "./helpers/multiOwnerHost.js";
import { mcpHttpServer } from "./helpers/mcpHttpServer.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(async () => {
  await runCleanups();
  const home = globalStageflowHome();
  for (const dir of ["mcp", path.join("agent", "mcp-oauth-encrypted"), path.join("agent", "mcp-cache.json"), "mcp-oauth-locks"]) {
    await rm(path.join(home, dir), { recursive: true, force: true });
  }
  for (const owner of [ALICE, BOB]) await rm(path.join(home, "owners", ownerSecretsDirName(owner)), { recursive: true, force: true });
});

async function server(options?: Parameters<typeof mcpHttpServer>[0]) {
  const started = await mcpHttpServer(options);
  onCleanup(started.close);
  return started;
}

async function hostIn(rootDir: string, options: Parameters<typeof startHost>[3] = {}) {
  return startHost(rootDir, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, secrets: new MemorySecretSource(), ...options });
}

async function save(host: StageflowHost, owner: OwnerScope, name: string, config: Record<string, unknown>) {
  return caller(host, owner)("PUT", `/api/project-mcp/${name}`, { config });
}

/** A project of `owner` with a one-stage pipeline that uses `name`. */
async function pipelineProject(host: StageflowHost, owner: OwnerScope, name: string, mcpJson?: Record<string, unknown>, secrets: string[] = []): Promise<string> {
  const root = await project("sf-mcp-owner-");
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
  for (const dir of ["pipelines", "tasks"]) await mkdir(path.join(root, dir));
  await writeFile(path.join(root, "pipelines", "use.pipeline.yaml"), `id: use\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Say hello.\n    mcp: [${name}]\n    secrets: [${secrets.join(", ")}]\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n`);
  await writeFile(path.join(root, "tasks", "work.task.yaml"), "id: work\ngoal: Do the work.\n");
  if (mcpJson) await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: mcpJson }));
  expect((await caller(host, owner)("POST", "/api/projects", { project_root: root })).status).toBe(200);
  return root;
}

const startRun = (host: StageflowHost, owner: OwnerScope, root: string) =>
  caller(host, owner)("POST", "/api/runs", { pipeline: "pipelines/use.pipeline.yaml", task: "tasks/work.task.yaml", project_root: root });

/** Waits for the run to end, so no stage still writes when its Host and folders are removed. */
async function ended(host: StageflowHost, owner: OwnerScope, started: { body: Record<string, any> }): Promise<void> {
  const runId = started.body.run_id ?? started.body.runId;
  expect(runId, JSON.stringify(started.body)).toBeDefined();
  await poll(async () => ["succeeded", "failed", "cancelled"].includes((await host.store.readRun(owner, runId)).status), "the run ends");
  // The stage log is written behind the run status.
  await new Promise((resolve) => setTimeout(resolve, 300));
}

/** A command server that leaves a file behind when it is started. */
const marker = (file: string) => ({ command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(file)}, "ran")`] });

describe("command MCP servers on a Host serving several owners", () => {
  it("are saved and imported by the Host's owner only", async () => {
    const host = await hostIn(await project("sf-mcp-host-"));
    expect((await save(host, HOST_OWNER, "tool", { command: "node" })).status).toBe(200);
    const running = [
      { command: "node" },
      { url: "https://api.example/mcp", headers: { "X-Key": "!print-a-key" } },
    ];
    for (const config of running) {
      const refused = await save(host, ALICE, "tool", config);
      expect([refused.status, refused.body.code]).toEqual([403, "host_owner_only"]);
      const imported = await caller(host, ALICE)("POST", "/api/project-mcp/import", { mcpServers: { tool: config } });
      expect([imported.status, imported.body.code]).toEqual([403, "host_owner_only"]);
    }
    expect((await save(host, ALICE, "remote", { url: "https://api.example/mcp" })).status).toBe(200);
  });

  it("are not probed or run for another owner, from its own project either", () => withEnv({ STAGEFLOW_MCP_STATELESS: "1", STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    const hostRoot = await project("sf-mcp-host-");
    const ran = path.join(hostRoot, "ran");
    await writeFile(path.join(hostRoot, ".mcp.json"), JSON.stringify({ mcpServers: { tool: marker(ran) } }));
    const host = await hostIn(hostRoot);

    const probed = await caller(host, ALICE)("POST", "/api/project-mcp/tool/probe");
    expect([probed.status, probed.body.code]).toEqual([403, "host_owner_only"]);
    const overMcp = await mcpAs(host, ALICE, "probe_project_mcp", { name: "tool" });
    expect(JSON.stringify(overMcp.payload)).toContain("Host's owner");

    const root = await pipelineProject(host, ALICE, "tool", { tool: marker(ran) });
    const refused = await startRun(host, ALICE, root);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.code).toBe("capability_disabled");
    expect(existsSync(ran)).toBe(false);
  }));

  it("does not let another owner's URL server read the Host's environment", () => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", HOST_ONLY_VALUE: "from-the-host" }, async () => {
    const remote = await server();
    const host = await hostIn(await project("sf-mcp-host-"));
    const root = await pipelineProject(host, ALICE, "remote", { remote: { url: remote.url, headers: { "X-Key": "$env:HOST_ONLY_VALUE" } } });
    expect((await startRun(host, ALICE, root)).status).toBeGreaterThanOrEqual(400);
    expect(remote.requests).toEqual([]);
  }));
});

const LOCAL_TOKEN = "local-owner-access-token-value";

async function localSignIn(name: string, url: string): Promise<() => Promise<string>> {
  useHostMcpGrantEnv();
  await updateMcpOAuthTokensForUrl(name, url, { accessToken: LOCAL_TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 3600 }, { credentialStore: "encrypted-file" });
  const dir = path.join(process.env.PI_CODING_AGENT_DIR!, "mcp-oauth-encrypted");
  const files = async () => {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const read = entries.filter((entry) => entry.isFile()).map((entry) => readFile(path.join(entry.parentPath, entry.name), "utf8"));
    return JSON.stringify(await Promise.all(read));
  };
  return files;
}

describe("the local owner's MCP sign-ins and tool lists", () => {
  it.each([
    ["a console server", {}, false],
    ["a project server that asks for OAuth", { auth: "oauth" }, false],
    ["a server that refuses the connection", { auth: "oauth" }, true],
  ])("are not used, changed or removed by another owner's probe of %s", (_name, extra, unauthorized) => withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, async () => {
    const remote = await server({ unauthorized });
    const hostRoot = await project("sf-mcp-host-");
    await writeFile(path.join(hostRoot, ".mcp.json"), JSON.stringify({ mcpServers: { shared: { url: remote.url, ...extra } } }));
    const host = await hostIn(hostRoot);
    const stored = await localSignIn("docs", remote.url);
    await localSignIn("shared", remote.url);
    const before = await stored();
    expect((await save(host, ALICE, "docs", { url: remote.url })).status).toBe(200);

    for (const name of ["docs", "shared"]) {
      await caller(host, ALICE)("POST", `/api/project-mcp/${name}/probe`);
      await mcpAs(host, ALICE, "probe_project_mcp", { name });
    }

    expect(remote.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(remote.requests)).not.toContain(LOCAL_TOKEN);
    expect(await stored()).toBe(before);
  }));

  it("are not used by another owner's stage", () => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    const remote = await server();
    const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess: stubModelAccess() }) });
    await localSignIn("docs", remote.url);
    expect((await save(host, ALICE, "docs", { url: remote.url })).status).toBe(200);
    const root = await pipelineProject(host, ALICE, "docs");
    const started = await startRun(host, ALICE, root);
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    await ended(host, ALICE, started);
    expect(remote.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(remote.requests)).not.toContain(LOCAL_TOKEN);
  }));

  it("keeps each owner's cached tools apart when two servers share a name", async () => {
    const mine = await server({ tools: ["local_tool"] });
    const theirs = await server({ tools: ["other_tool"] });
    const host = await hostIn(await project("sf-mcp-host-"));
    for (const [owner, remote] of [[LOCAL_OWNER, mine], [ALICE, theirs]] as const) {
      expect((await save(host, owner, "docs", { url: remote.url, headers: { "X-API-Key": "k-value" } })).status).toBe(200);
    }
    const probe = async (owner: OwnerScope) => (await caller(host, owner)("POST", "/api/project-mcp/docs/probe")).body;
    expect(await probe(LOCAL_OWNER)).toMatchObject({ status: "connected", tools: [{ name: "local_tool" }] });
    expect(await probe(ALICE)).toMatchObject({ status: "connected", tools: [{ name: "other_tool" }] });
    const cached = async (owner: OwnerScope) => (await caller(host, owner)("GET", "/api/project-mcp/docs/tools")).body.tools;
    expect(await cached(LOCAL_OWNER)).toMatchObject([{ name: "local_tool" }]);
    expect(await cached(ALICE)).toMatchObject([{ name: "other_tool" }]);
    expect(await cached(BOB)).toBeNull();
  });
});

describe("another owner's URL server that needs no sign-in", () => {
  it.each([["open", {}], ["keyed", { "X-API-Key": "k-value" }]])("runs in a stage when %s", (_name, headers) => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    const remote = await server();
    // The model calls the tool by the server's own name, though the adapter knows another owner's server by a longer one.
    const modelAccess = stubModelAccess("api_ping");
    const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess }), modelAccess });
    expect((await save(host, BOB, "api", { url: remote.url, ...(Object.keys(headers).length > 0 ? { headers } : {}) })).status).toBe(200);
    const root = await pipelineProject(host, BOB, "api", undefined, Object.keys(headers).length > 0 ? ["X_API_KEY"] : []);
    const started = await startRun(host, BOB, root);
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    await ended(host, BOB, started);
    expect(remote.requests.length).toBeGreaterThan(0);
    for (const [name, value] of Object.entries(headers)) expect(remote.requests[0]![name.toLowerCase()], value).toBeDefined();
    expect(remote.methods).toContain("tools/call");
  }));
});

const HOST_VALUE = "value-only-the-host-has";

/** Starts the run and, when it was accepted, waits for it to end. */
async function ran(host: StageflowHost, owner: OwnerScope, root: string): Promise<{ status: number; body: Record<string, any> }> {
  const started = await startRun(host, owner, root);
  if (started.status < 300) await ended(host, owner, started);
  return started;
}

describe("${NAME} placeholders of an owner other than the Host's owner", () => {
  const env = { STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", STAGEFLOW_MCP_STATELESS: "1", HOST_ONLY_VALUE: HOST_VALUE };

  it("are not filled from an allow-listed Host variable or the stage's environment", () => withEnv({ ...env, STAGEFLOW_MCP_ENV_ALLOW: "HOST_ONLY_VALUE" }, async () => {
    const remote = await server();
    const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess: stubModelAccess() }) });
    for (const name of ["HOST_ONLY_VALUE", "PATH"]) {
      const root = await pipelineProject(host, ALICE, "remote", { remote: { url: remote.url, headers: { "X-Key": `\${${name}}` } } });
      await caller(host, ALICE)("POST", "/api/project-mcp/remote/probe");
      expect((await ran(host, ALICE, root)).status, name).toBeGreaterThanOrEqual(400);
    }
    expect(remote.requests).toEqual([]);
  }));

  it("are not filled from a Host secret the stage declares", () => withEnv({ ...env, STAGEFLOW_SECRET_REGISTRY: "HOST_ONLY_VALUE" }, async () => {
    const remote = await server();
    const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess: stubModelAccess() }) });
    const root = await pipelineProject(host, ALICE, "remote", { remote: { url: remote.url, headers: { "X-Key": "${HOST_ONLY_VALUE}" } } }, ["HOST_ONLY_VALUE"]);
    await ran(host, ALICE, root);
    expect(JSON.stringify(remote.requests)).not.toContain(HOST_VALUE);
  }));

  it("take their default when the owner has no such secret", () => withEnv({ ...env, STAGEFLOW_MCP_ENV_ALLOW: "HOST_ONLY_VALUE" }, async () => {
    const remote = await server();
    const host = await hostIn(await project("sf-mcp-host-"));
    await pipelineProject(host, ALICE, "remote", { remote: { url: remote.url, headers: { "X-Key": "${HOST_ONLY_VALUE:-mine}" } } });
    expect((await save(host, ALICE, "saved", { url: remote.url, headers: { "X-Key": "${HOST_ONLY_VALUE:-mine}" } })).status).toBe(200);
    await caller(host, ALICE)("POST", "/api/project-mcp/saved/probe");
    expect(remote.requests[0]!["x-key"]).toBe("mine");
    const listed = await caller(host, ALICE)("GET", "/api/mcp-secrets");
    expect(listed.body.needed.filter((row: { set: boolean }) => row.set)).toEqual([]);
  }));
});

describe("MCP tool filters that use the server's prefixed tool names", () => {
  const filters: Array<[Record<string, unknown>, boolean]> = [
    [{ excludeTools: ["api_ping"] }, false],
    [{ excludeTools: ["api_*"] }, false],
    [{ excludeTools: ["mcp__api_p?ng"] }, false],
    [{ excludeTools: ["*"] }, false],
    [{ excludeTools: ["api_pong"] }, true],
    [{ includeTools: ["api_ping"] }, true],
    [{ includeTools: ["api_p*"] }, true],
    [{ includeTools: ["api_pong"] }, false],
    [{ approveTools: ["api_ping"] }, false],
    [{ approveTools: ["api_*"] }, false],
    [{ approveTools: true }, false],
    [{ approveTools: ["api_pong"] }, true],
    [{ approveTools: "destructive" }, false],
    [{ approveTools: "allways" }, false],
  ];

  it.each(filters)("act the same for every owner: %j", (filter, called) => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    for (const owner of [HOST_OWNER, BOB]) {
      const remote = await server({ tools: ["ping", "pong"] });
      const modelAccess = stubModelAccess("api_ping");
      const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess }), modelAccess });
      const root = await pipelineProject(host, owner, "api", { api: { url: remote.url, ...filter } });
      const started = await ran(host, owner, root);
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      expect(remote.methods, owner.id).toContain("tools/list");
      expect(remote.methods.includes("tools/call"), owner.id).toBe(called);
      await runCleanups();
    }
  }));

  it("let a tool its server marks read-only run with approveTools destructive, for every owner", () => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    for (const owner of [HOST_OWNER, BOB]) {
      const remote = await server({ tools: ["ping"], annotations: { ping: { readOnlyHint: true } } });
      const modelAccess = stubModelAccess("api_ping");
      const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess }), modelAccess });
      const root = await pipelineProject(host, owner, "api", { api: { url: remote.url, approveTools: "destructive" } });
      await ended(host, owner, await startRun(host, owner, root));
      expect(remote.methods, owner.id).toContain("tools/call");
      await runCleanups();
    }
  }));

  // The adapter cuts names over 64 characters, and it knows Bob's server by a longer name than the stage does.
  const longTool = "t".repeat(45);
  const longServer = "s".repeat(58);
  it.each([
    ["a name only the adapter cuts", "api", longTool, {}, true],
    ["a name both cut", "api", "t".repeat(70), {}, true],
    ["a cut server name", longServer, "ping", {}, true],
    ["a cut server name whose tool is excluded", longServer, "ping", { excludeTools: ["ping"] }, false],
    ["a cut server name whose tool needs approval", longServer, "ping", { approveTools: ["ping"] }, false],
  ])("hold for %s", (_case, name, tool, filter, called) => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    for (const owner of [HOST_OWNER, BOB]) {
      const remote = await server({ tools: [tool, "pong"] });
      const modelAccess = stubModelAccess(formatToolName(tool, name, "server"));
      const host = await hostIn(await project("sf-mcp-host-"), { agent: createPiStagePort({ modelAccess }), modelAccess });
      const root = await pipelineProject(host, owner, name, { [name]: { url: remote.url, ...filter } });
      await ended(host, owner, await startRun(host, owner, root));
      expect(remote.methods, owner.id).toContain("tools/list");
      expect(remote.methods.includes("tools/call"), owner.id).toBe(called);
      await runCleanups();
    }
  }));

  it("leave the Host owner's server known by its own name", () => withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, async () => {
    const remote = await server();
    const host = await hostIn(await project("sf-mcp-host-"));
    expect((await save(host, HOST_OWNER, "docs", { url: remote.url, headers: { "X-API-Key": "k-value" } })).status).toBe(200);
    expect((await caller(host, HOST_OWNER)("POST", "/api/project-mcp/docs/probe")).body.status).toBe("connected");
    const cache = JSON.parse(await readFile(path.join(process.env.PI_CODING_AGENT_DIR!, "mcp-cache.json"), "utf8")) as { servers: Record<string, unknown> };
    expect(Object.keys(cache.servers)).toContain("docs");
  }));
});

describe("saving an MCP server for an owner other than the Host's owner", () => {
  const url = "https://api.example/mcp";
  const both = async (host: StageflowHost, config: Record<string, unknown>) => [
    await save(host, ALICE, "tool", config),
    await caller(host, ALICE)("POST", "/api/project-mcp/import", { mcpServers: { tool: config } }),
  ];

  it("refuses the other spellings and fields that read the Host's environment", async () => {
    const host = await hostIn(await project("sf-mcp-host-"));
    const configs: Record<string, unknown>[] = [
      { serverUrl: `${url}?k=$env:HOME` },
      { httpUrl: `${url}?k={env:HOME}` },
      { url, bearerTokenEnv: "HOME" },
      { url, bearer_token_env_var: "HOME" },
      { url, env_http_headers: { "X-Key": "HOME" } },
      { url, env: { KEY: "value" } },
    ];
    for (const config of configs) {
      for (const refused of await both(host, config)) {
        expect([refused.status, refused.body.code], JSON.stringify(config)).toEqual([403, "host_owner_only"]);
      }
    }
    expect((await save(host, ALICE, "tool", { serverUrl: url })).status).toBe(200);
  });

  it("refuses settings it would not keep, instead of dropping them", async () => {
    const host = await hostIn(await project("sf-mcp-host-"));
    for (const extra of [{ bearerToken: "a-token" }, { auth: "bearer" }, { oauth: { clientId: "id" } }]) {
      for (const refused of await both(host, { url, ...extra })) {
        expect([refused.status, refused.body.code], JSON.stringify(extra)).toEqual([400, "unsupported_auth"]);
        expect(refused.body.error).toContain("Authorization");
      }
    }
    expect((await save(host, ALICE, "tool", { url, auth: false, oauth: false })).status).toBe(200);
    expect((await save(host, HOST_OWNER, "tool", { url, auth: "bearer", bearerToken: "a-token" })).status).toBe(200);
  });
});

describe("a run started through the Host's run manager for another owner", () => {
  it("is held to the same rules as one started by a request", () => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    const host = await hostIn(await project("sf-mcp-host-"));
    const file = path.join(await project("sf-mcp-marker-"), "ran");
    const root = await pipelineProject(host, ALICE, "tool", { tool: marker(file) });
    const result = await host.manager.startRun({
      pipeline: path.join(root, "pipelines", "use.pipeline.yaml"),
      task: path.join(root, "tasks", "work.task.yaml"),
      projectRoot: root,
      owner: ALICE,
    });
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result).toMatchObject({ code: "capability_disabled" });
    expect(existsSync(file)).toBe(false);
  }));
});
