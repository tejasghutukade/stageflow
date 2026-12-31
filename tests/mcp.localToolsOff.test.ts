import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { validatePipeline } from "../src/config/validateCatalog.js";
import { buildStageEnvironment } from "../src/runtime/stageEnvironment.js";
import { stageCapabilityFailure } from "../src/runtime/inprocessStage.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { caller, HOST_OWNER, mcpAs, project, resolveOwner, runCleanups, startHost } from "./helpers/multiOwnerHost.js";

const DISABLED = "STAGEFLOW_DISABLED_CAPABILITIES";
const URL_ = "https://api.example/mcp";
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await runCleanups();
  for (const dir of ["mcp", "owners"]) await rm(path.join(globalStageflowHome(), dir), { recursive: true, force: true });
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function rootWith(servers: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-tools-off-"));
  roots.push(root);
  await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
  return root;
}

const RUNS_COMMAND: Array<[string, Record<string, unknown>]> = [
  ["a header command", { url: URL_, headers: { "X-Key": "!print-a-key" } }],
  ["an aliased header command", { url: URL_, http_headers: { "X-Key": "!print-a-key" } }],
  ["a request headers command", { url: URL_, requestHeadersCommand: { command: "print-headers" } }],
  ["a headers helper", { url: URL_, headersHelper: "print-headers" }],
  ["a bearer token command", { url: URL_, bearerToken: "!print-a-key" }],
  ["an oauth command", { url: URL_, oauth: { clientSecret: "!print-a-key" } }],
  ["a socket", { url: URL_, socket: "/tmp/mux.sock" }],
];
const READS_ENV: Array<[string, Record<string, unknown>]> = [
  ["a braced env header", { url: URL_, headers: { "X-Key": "{env:HOST_ONLY_VALUE}" } }],
  ["a $env: header", { url: URL_, headers: { "X-Key": "$env:HOST_ONLY_VALUE" } }],
  ["a $env: url", { url: `${URL_}?k=$env:HOST_ONLY_VALUE` }],
  ["a $env: bearer token", { url: URL_, bearerToken: "$env:HOST_ONLY_VALUE" }],
  ["an env oauth value", { url: URL_, oauth: { clientId: "{env:HOST_ONLY_VALUE}" } }],
];
const ENV_FIELDS: Array<[string, Record<string, unknown>]> = [
  ["bearerTokenEnv", { url: URL_, bearerTokenEnv: "HOST_ONLY_VALUE" }],
  ["bearer_token_env_var", { url: URL_, bearer_token_env_var: "HOST_ONLY_VALUE" }],
  ["env_http_headers", { url: URL_, env_http_headers: { "X-Key": "HOST_ONLY_VALUE" } }],
  ["env", { url: URL_, env: { A: "b" } }],
];

const FILLED_BY_THE_ADAPTER: Array<[string, (value: string) => Record<string, unknown>]> = [
  ["a bearer token", (value) => ({ auth: "bearer", bearerToken: value })],
  ["an oauth client secret", (value) => ({ oauth: { clientSecret: value } })],
  ["an oauth scope", (value) => ({ oauth: { scope: value } })],
  ["an authorization param", (value) => ({ oauth: { authorizationParams: { a: value } } })],
  ["a CA file", (value) => ({ caFile: value })],
];

const asLocal = (options: Parameters<typeof resolveStageMcpServers>[0]) => runWithOwner(LOCAL_OWNER, () => resolveStageMcpServers(options));
const resolve = (projectRoot: string, scope: "agent" | "probe" | "stage" | undefined) =>
  asLocal({
    projectRoot,
    allowlist: ["remote"],
    env: { HOST_ONLY_VALUE: "from-the-host" },
    hostEnv: {},
    ...(scope === "stage" ? { scope: { kind: "stage", secrets: [] } } : scope ? { scope: { kind: scope } } : {}),
  });

describe("URL MCP servers with local_tool_servers off, at run time", () => {
  it.each([...RUNS_COMMAND, ...READS_ENV])("refuses %s in every scope", async (_label, entry) => {
    const root = await rootWith({ remote: entry });
    vi.stubEnv(DISABLED, "local_tool_servers");
    for (const scope of ["agent", "probe", "stage", undefined] as const) {
      await expect(resolve(root, scope), String(scope)).rejects.toMatchObject({ code: "capability_disabled" });
    }
    expect(await stageCapabilityFailure({ stageId: "s", stage: { model: "anthropic/x", mcp: ["remote"] }, pipelineAgent: undefined, projectRoot: root })).toMatch(/^stage\.capability_unavailable: .*"remote".*local_tool_servers/);
  });

  it.each(ENV_FIELDS)("drops %s", async (label, entry) => {
    const root = await rootWith({ remote: entry });
    vi.stubEnv(DISABLED, "local_tool_servers");
    expect((await resolve(root, "agent")).remote).not.toHaveProperty(label);
  });

  it("refuses a filled value that would run a command", async () => {
    const root = await rootWith({ remote: { url: URL_, headers: { "X-Key": "${KEY}" } } });
    vi.stubEnv(DISABLED, "local_tool_servers");
    await expect(asLocal({ projectRoot: root, allowlist: ["remote"], env: { KEY: "!print-a-key" }, scope: { kind: "stage", secrets: [] } }))
      .rejects.toMatchObject({ code: "capability_disabled" });
  });

  it("fills ${NAME} in sign-in settings by the scope's rules", async () => {
    const root = await rootWith({ remote: { type: "http", url: URL_, headers: { "X-Key": "${HOST_ONLY_VALUE}" }, bearerToken: "${HOST_ONLY_VALUE}", auth: "bearer", oauth: { scope: "${HOST_ONLY_VALUE}", authorizationParams: { a: "${HOST_ONLY_VALUE}" } }, caFile: "/ca/${HOST_ONLY_VALUE}" } });
    vi.stubEnv(DISABLED, "local_tool_servers");
    expect((await resolve(root, "stage")).remote).toEqual({ type: "http", url: URL_, headers: { "X-Key": "from-the-host" }, bearerToken: "from-the-host", auth: "bearer", oauth: { scope: "from-the-host", authorizationParams: { a: "from-the-host" } }, caFile: "/ca/from-the-host" });
  });

  it.each(FILLED_BY_THE_ADAPTER)("leaves no name in %s for the adapter to read from the Host", async (_label, fields) => {
    const root = await rootWith({ remote: { url: URL_, ...fields("${HOST_ONLY_VALUE}") } });
    vi.stubEnv(DISABLED, "local_tool_servers");
    for (const scope of ["agent", "probe"] as const) {
      await expect(resolve(root, scope), scope).rejects.toMatchObject({ code: "unresolved_var" });
    }
  });

  it.each(FILLED_BY_THE_ADAPTER)("refuses %s that becomes a command when filled", async (_label, fields) => {
    const root = await rootWith({ remote: { url: URL_, ...fields("${EMPTY}!print-a-key") } });
    vi.stubEnv(DISABLED, "local_tool_servers");
    await expect(asLocal({ projectRoot: root, allowlist: ["remote"], env: { EMPTY: "" }, scope: { kind: "stage", secrets: [] } }))
      .rejects.toMatchObject({ code: "capability_disabled" });
    await expect(asLocal({ projectRoot: root, allowlist: ["remote"], env: {}, scope: { kind: "agent" } })).rejects.toMatchObject({ code: "unresolved_var" });
  });

  it("changes nothing with the capability on", async () => {
    for (const [, entry] of [...RUNS_COMMAND, ...READS_ENV, ...ENV_FIELDS]) {
      const root = await rootWith({ remote: entry });
      expect((await resolve(root, "agent")).remote).toEqual(entry);
    }
  });

  it("is reported by validation", async () => {
    const root = await rootWith({ remote: { url: URL_, headers: { "X-Key": "!print-a-key" } } });
    await mkdir(path.join(root, "p"));
    await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [p]\n  tasks: []\n");
    const pipeline = path.join(root, "p", "use.pipeline.yaml");
    await writeFile(pipeline, "id: use\nmodel: anthropic/claude-sonnet-4-5\nstages:\n  - id: s\n    system_prompt: Say hello.\n    mcp: [remote]\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n");
    vi.stubEnv(DISABLED, "local_tool_servers");
    const result = await validatePipeline(pipeline, { cwd: root });
    expect(result.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "stage.capability_unavailable" })]));
  });

  it("reaches the stage worker, whatever a grant says", () => {
    const { env } = buildStageEnvironment({
      hostEnv: { [DISABLED]: "local_tool_servers" },
      owner: LOCAL_OWNER,
      grants: { env: { [DISABLED]: "" }, registeredSecretNames: [], declaredSecretNames: [] },
    });
    expect(env[DISABLED]).toBe("local_tool_servers");
  });
});

describe("saving URL MCP servers with local_tool_servers off", () => {
  async function host() {
    vi.stubEnv(DISABLED, "local_tool_servers");
    vi.stubEnv("STAGEFLOW_MCP_STATELESS", "1");
    const root = await project("sf-tools-off-host-");
    return { root, host: await startHost(root, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, secrets: new MemorySecretSource() }) };
  }

  it("refuses the Host owner's save and import", async () => {
    const { host: running } = await host();
    const call = caller(running, HOST_OWNER);
    const refused = { status: 403, body: { code: "capability_disabled", capability: "local_tool_servers" } };
    for (const [label, config] of [...RUNS_COMMAND, ...READS_ENV, ...ENV_FIELDS, ["a serverUrl alias", { serverUrl: URL_, headers: { "X-Key": "$env:A" } }] as const]) {
      expect(await call("PUT", "/api/project-mcp/remote", { config }), label).toMatchObject(refused);
      expect(await call("POST", "/api/project-mcp/import", { mcpServers: { remote: config } }), label).toMatchObject(refused);
    }
    expect((await call("PUT", "/api/project-mcp/remote", { config: { url: URL_, headers: { "X-Key": "${KEY}" } } })).status).toBe(200);
  });

  it("refuses a probe of a project server over HTTP and MCP", async () => {
    const { host: running, root } = await host();
    await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { remote: { url: URL_, headers: { "X-Key": "!print-a-key" } } } }));
    expect(await caller(running, HOST_OWNER)("POST", "/api/project-mcp/remote/probe")).toMatchObject({ status: 403, body: { code: "capability_disabled" } });
    expect(JSON.stringify((await mcpAs(running, HOST_OWNER, "probe_project_mcp", { name: "remote" })).payload)).toContain("capability_disabled");
  });
});
