import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StagePort, StageRunInput } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { ownerSecretsDirName } from "../src/secrets/fileSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, BOB, caller, mcpAs, poll, project, resolveOwner, runCleanups, startHost } from "./helpers/multiOwnerHost.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(async () => {
  await runCleanups();
  const home = globalStageflowHome();
  await rm(path.join(home, "mcp"), { recursive: true, force: true });
  for (const owner of [ALICE, BOB]) await rm(path.join(home, "owners", ownerSecretsDirName(owner)), { recursive: true, force: true });
});

const OWNERS = [LOCAL_OWNER, ALICE, BOB] as const;
const serverOf = (owner: OwnerScope) => `${owner.id}-tools`;

/** Records the MCP servers each stage was given. */
function recordingAgent(): { agent: StagePort; given: Array<Record<string, unknown>> } {
  const given: Array<Record<string, unknown>> = [];
  const inner = scriptedFakeAgent([]);
  const record = (input: StageRunInput): void => {
    given.push({ ...(input.resolvedMcpServers ?? {}) });
    throw new Error("recorded");
  };
  return { given, agent: { ...inner, openStage: (input) => (record(input), inner.openStage(input)), runStage: async (input) => (record(input), inner.runStage(input)) } };
}

async function ownerProject(host: Awaited<ReturnType<typeof startHost>>, owner: OwnerScope, mcpServer: string): Promise<string> {
  const root = await project("sf-mcp-owner-");
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
  for (const dir of ["pipelines", "tasks"]) await mkdir(path.join(root, dir));
  await writeFile(path.join(root, "pipelines", "use.pipeline.yaml"), `id: use\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Say hello.\n    mcp: [${mcpServer}]\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n`);
  await writeFile(path.join(root, "tasks", "work.task.yaml"), "id: work\ngoal: Do the work.\n");
  expect((await caller(host, owner)("POST", "/api/projects", { project_root: root })).status).toBe(200);
  return root;
}

describe.each([
  ["files", {}],
  ["a config store", { stores: true }],
])("console MCP servers of several owners, kept in %s", (_name, options) => {
  async function start(agent: StagePort) {
    const { memoryStores } = await import("./helpers/multiOwnerHost.js");
    const agents = new MemoryAgentStore();
    const timers = new MemoryTimerStore();
    const { scratch } = await import("./helpers/multiOwnerHost.js");
    const config = new MemoryHostConfigStore();
    const host = await startHost(await project("sf-mcp-host-"), agents, timers, {
      resolveOwner,
      agent,
      secrets: new MemorySecretSource(),
      stores: { ...memoryStores(await scratch("sf-mcp-ws-"), agents, timers), ...("stores" in options ? { config } : {}) },
    });
    for (const owner of OWNERS) {
      const saved = await caller(host, owner)("PUT", `/api/project-mcp/${serverOf(owner)}`, { config: { url: `https://${owner.id}.example/mcp` } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }
    return { host, config };
  }

  it("shows, reads back, changes and removes only the owner's own, in the console", async () => {
    const { host } = await start(recordingAgent().agent);
    for (const owner of OWNERS) {
      const call = caller(host, owner);
      const listed = await call("GET", "/api/project-mcp");
      expect(listed.body.servers.map((server: { name: string }) => server.name)).toEqual([serverOf(owner)]);
      for (const other of OWNERS.filter((candidate) => candidate !== owner)) {
        expect((await call("GET", `/api/project-mcp/${serverOf(other)}`)).status).toBe(404);
        expect((await call("DELETE", `/api/project-mcp/${serverOf(other)}`)).status).toBe(404);
        expect((await call("POST", `/api/project-mcp/${serverOf(other)}/probe`)).body).toMatchObject({ status: expect.stringMatching(/^(invalid_config|missing_catalog)$/) });
      }
    }
    expect((await caller(host, ALICE)("DELETE", `/api/project-mcp/${serverOf(ALICE)}`)).status).toBe(200);
    expect((await caller(host, ALICE)("GET", "/api/project-mcp")).body.servers).toEqual([]);
    expect((await caller(host, BOB)("GET", `/api/project-mcp/${serverOf(BOB)}`)).status).toBe(200);
  });

  it("lists only the owner's own over MCP", () => withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, async () => {
    const { host } = await start(recordingAgent().agent);
    for (const owner of OWNERS) {
      const listed = await mcpAs(host, owner, "list_catalog", { kind: "mcp_servers" });
      expect(listed.isError, JSON.stringify(listed.payload)).toBe(false);
      expect(listed.payload.servers.map((server: { name: string }) => server.name)).toEqual([serverOf(owner)]);
    }
  }));

  it("gives a stage only the servers of the run's owner", () => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    const { agent, given } = recordingAgent();
    const { host } = await start(agent);
    const run = async (owner: OwnerScope, server: string) => {
      const root = await ownerProject(host, owner, server);
      return caller(host, owner)("POST", "/api/runs", { pipeline: "pipelines/use.pipeline.yaml", task: "tasks/work.task.yaml", project_root: root });
    };
    const refused = await run(BOB, serverOf(ALICE));
    expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(refused.body)).toContain(serverOf(ALICE));
    expect(given).toEqual([]);

    const started = await run(ALICE, serverOf(ALICE));
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    await poll(async () => given.length === 1, "the stage opens");
    expect(Object.keys(given[0]!)).toEqual([serverOf(ALICE)]);
  }));
});

describe("console MCP files", () => {
  it("keeps the local owner's file and gives another owner its own", async () => {
    const host = await startHost(await project("sf-mcp-host-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
    for (const owner of [LOCAL_OWNER, ALICE]) {
      expect((await caller(host, owner)("PUT", `/api/project-mcp/${serverOf(owner)}`, { config: { url: "https://api.example/mcp" } })).status).toBe(200);
    }
    const home = globalStageflowHome();
    const read = async (file: string) => Object.keys(JSON.parse(await readFile(file, "utf8")).mcpServers);
    expect(await read(path.join(home, "mcp", ".mcp.json"))).toEqual([serverOf(LOCAL_OWNER)]);
    expect(await read(path.join(home, "owners", ownerSecretsDirName(ALICE), "mcp", ".mcp.json"))).toEqual([serverOf(ALICE)]);
  });
});

describe("MCP sign-ins on a Host serving several owners", () => {
  it("are the local owner's: another owner cannot start, finish or remove one", async () => {
    const host = await startHost(await project("sf-mcp-host-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, secrets: new MemorySecretSource() });
    const call = caller(host, ALICE);
    expect((await call("PUT", "/api/project-mcp/docs", { config: { url: "https://docs.example/mcp" } })).status).toBe(200);
    for (const [method, route, body] of [
      ["POST", "/api/project-mcp/docs/oauth/start", undefined],
      ["POST", "/api/project-mcp/docs/oauth/complete", { input: "code-1234" }],
      ["DELETE", "/api/project-mcp/docs/oauth", undefined],
    ] as const) {
      const refused = await call(method, route, body);
      expect([refused.status, refused.body.code], `${method} ${route}`).toEqual([403, "local_owner_only"]);
    }
    expect((await call("GET", "/api/project-mcp/docs/oauth")).body.status).toBe("not_authenticated");
    expect((await call("DELETE", "/api/project-mcp/docs")).status).toBe(200);
  });
});
