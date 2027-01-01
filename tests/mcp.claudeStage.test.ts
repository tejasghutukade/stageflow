import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { ClaudeAgentAdapter } from "../src/agent/claudeAdapter.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StageRunInput } from "../src/agent/port.js";
import { resetFrozenHostLoginServersForTests } from "../src/config/hostLoginMcp.js";
import { saveHostMcpServer, setMcpSecret } from "../src/config/mcpHostCatalog.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { openStageAttempt } from "../src/runtime/stageAttemptBootstrap.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: () => ({}),
  createSdkMcpServer: () => ({ type: "sdk", name: "stageflow", instance: {} }),
  query: vi.fn(() => Object.assign((async function* () {})(), { interrupt: vi.fn() })),
}));

const ENV = ["STAGEFLOW_HOME", "PI_CODING_AGENT_DIR"] as const;
const before: Record<string, string | undefined> = {};
const servers: FakeMcpServer[] = [];
const dirs: string[] = [];
let home: string;
let project: string;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeEach(async () => {
  for (const name of ENV) before[name] = process.env[name];
  home = await tempDir("sf-mcp-claude-home-");
  project = await tempDir("sf-mcp-claude-project-");
  process.env.STAGEFLOW_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  resetGlobalStageflowHomeForTests();
  resetFrozenHostLoginServersForTests();
  vi.mocked(query).mockClear();
});

afterEach(async () => {
  for (const name of ENV) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  resetGlobalStageflowHomeForTests();
  resetFrozenHostLoginServersForTests();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Boots a Claude stage on server `srv` as a run does, then hands it to the Claude backend. */
async function claudeStage(secrets: string[] = []): Promise<{ reason?: string; reachedModel: boolean }> {
  const store = createRunStore({ rootDir: await tempDir("sf-mcp-claude-runs-") });
  const run = await store.createRun({ owner: LOCAL_OWNER, pipelineId: "p", taskYaml: "id: t\ngoal: g\n" });
  const fake = scriptedFakeAgent({ steps: [{ type: "fail", reason: "unused" }] });
  let opened: StageRunInput | undefined;
  const agent: typeof fake = {
    ...fake,
    openStage: (input) => {
      opened = input;
      return fake.openStage!(input);
    },
  };
  const stage = { id: "use", system_prompt: "x", model: "anthropic/claude-sonnet-4-5", mcp: ["srv"], secrets: secrets.map((name) => ({ name })) };
  const result = await openStageAttempt({
    agent,
    store,
    owner: LOCAL_OWNER,
    runId: run.runId,
    stage,
    task: { id: "t", goal: "g" },
    dag: { nodes: [{ id: "use" }], edges: [] } as never,
    workspaceDir: run.workspaceDir,
    factoryCwd: project,
  });
  expect(result).toMatchObject({ ok: true });
  const outcome = await new ClaudeAgentAdapter().runStage(opened!);
  return {
    ...(outcome.ok ? {} : { reason: outcome.reason }),
    reachedModel: vi.mocked(query).mock.calls.length > 0,
  };
}

async function started(): Promise<FakeMcpServer> {
  const server = await fakeMcpServer({ auth: "open" });
  servers.push(server);
  return server;
}

describe("a Claude stage with an HTTP MCP server", () => {
  it.each([
    ["an Authorization header", "/mcp", { Authorization: "Bearer project-token-value" }],
    ["a header of its own", "/mcp", { "X-API-Key": "project-api-key-value" }],
    ["an id in its url", "/mcp/3f1c9a52-7b40-4c1e-9d2a-6f8e1b7c4a10", undefined],
  ])("runs a project server with %s", async (_kind, route, headers) => {
    await writeFile(
      path.join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { srv: { url: `https://srv.example${route}`, ...(headers ? { headers } : {}) } } }),
    );
    expect((await claudeStage()).reachedModel).toBe(true);
  });

  it("refuses a console server with a header of its own that needs no sign-in", async () => {
    const server = await started();
    await saveHostMcpServer("srv", { url: server.url, headers: { "X-API-Key": "console-api-key-value" } });
    expect(await claudeStage(["X_API_KEY"])).toEqual({ reason: "oauth_backend_unsupported", reachedModel: false });
  });

  it("refuses a console server with a console secret in a setting header", async () => {
    const server = await started();
    await setMcpSecret("TEAM_TOKEN", "console-team-token-value");
    await saveHostMcpServer("srv", { url: server.url, headers: { "X-Project-Id": "${TEAM_TOKEN}" } });
    expect(await claudeStage(["TEAM_TOKEN"])).toEqual({ reason: "oauth_backend_unsupported", reachedModel: false });
  });

  it("runs a console server that carries no credential", async () => {
    const server = await started();
    await saveHostMcpServer("srv", { url: server.url, headers: { "X-Region": "europe-north" } });
    expect((await claudeStage()).reachedModel).toBe(true);
  });
});
