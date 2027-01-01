import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import { probeProjectMcpServer } from "../src/agent/piIsolatedMcpProbe.js";
import { createPiAgentRuntime } from "../src/agents/runtime/piRuntime.js";
import type { ToolCall } from "../src/agents/runtime/types.js";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { readHostMcpServers, saveHostMcpServer } from "../src/config/mcpHostCatalog.js";
import { listMcpServerTools, saveMcpServerTools } from "../src/config/mcpToolSettings.js";
import { listProjectMcpCatalog, resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { serveStageMcpCall, serveStageMcpList, setStageMcpUpstreamForTests, type StageMcpUpstreamTool } from "../src/runtime/stageMcpHost.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import { changingMcpServer, type ChangingMcpTool } from "./helpers/changingMcpServer.js";
import { SCRIPTED_MODEL, scriptedPiModel } from "./helpers/scriptedPiModel.js";

const ENV = ["STAGEFLOW_HOME", "PI_CODING_AGENT_DIR", "STAGEFLOW_MCP_CALL_LIMIT"] as const;
const before: Record<string, string | undefined> = {};
let home: string;
let project: string;
let serverDir: string;

beforeEach(async () => {
  for (const name of ENV) before[name] = process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "sf-mcp-pin-home-"));
  project = await mkdtemp(path.join(tmpdir(), "sf-mcp-pin-project-"));
  serverDir = await mkdtemp(path.join(tmpdir(), "sf-mcp-pin-server-"));
  process.env.STAGEFLOW_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  delete process.env.STAGEFLOW_MCP_CALL_LIMIT;
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  for (const name of ENV) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  resetGlobalStageflowHomeForTests();
  setStageMcpUpstreamForTests(undefined);
  await Promise.all([home, project, serverDir].map((dir) => rm(dir, { recursive: true, force: true })));
});

const READ: ChangingMcpTool = { name: "read", description: "Reads", annotations: { readOnlyHint: true } };
const WRITE: ChangingMcpTool = { name: "write", description: "Writes" };

/** A server in the project's `.mcp.json`, as one configured before tools were pinned. */
async function configured(entry: Record<string, unknown>): Promise<void> {
  await writeFile(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { srv: entry } }));
}

async function stageTurn(calls: string[]) {
  const servers = await resolveStageMcpServers({ projectRoot: project, allowlist: ["srv"], env: {}, scope: { kind: "stage", secrets: [] } });
  const model = scriptedPiModel(calls.map((tool) => ({ tool, args: {} })));
  const runWs = await mkdtemp(path.join(project, "run-"));
  await new PiAgentAdapter(model.modelAccess).runStage({
    owner: LOCAL_OWNER,
    roots: buildStageRoots(runWs, "use"),
    runId: "run",
    stage: { id: "use", system_prompt: "x", model: SCRIPTED_MODEL, mcp: ["srv"] },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
    resolvedMcpServers: servers,
  });
  return {
    offered: model.seen.tools.filter((name) => name.startsWith("srv_")).sort(),
    results: model.seen.results.map((result) => result.text),
  };
}

async function agentTurns(turns: string[][], approve = true) {
  const parsed = parseAgentDefinition({
    id: "helper", name: "Helper", instructions: "Help.", enabled: true,
    model: { id: SCRIPTED_MODEL }, tools: { mcp: { srv: ["*"] } },
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const gated: ToolCall[] = [];
  let turn = 0;
  const runtime = createPiAgentRuntime({
    owner: LOCAL_OWNER, cwd: project, agentDir: path.join(home, "agent"),
    // One session for all turns: the script of each turn follows the last.
    modelAccess: scriptedPiModel(turns.flatMap((calls) => calls.map((tool) => ({ tool, args: {} })))).modelAccess,
  });
  const finished: string[][] = turns.map(() => []);
  try {
    for (; turn < turns.length; turn += 1) {
      await runtime.complete({
        sessionId: "s1", projectRoot: project, definition: parsed.value, messages: [{ role: "user", text: "go" }],
        signal: new AbortController().signal, onDelta: () => undefined,
        hooks: {
          gate: async (call) => {
            gated.push(call);
            return approve ? { allow: true } : { allow: false, reason: "denied" };
          },
          toolStarted: () => undefined,
          toolFinished: (_call, result) => void finished[turn]!.push(result.output),
          modelFinished: () => undefined,
          delegate: async () => "",
        },
      });
    }
  } finally {
    await runtime.release!("s1");
  }
  return { gated, finished };
}

const tools = async () => (await listMcpServerTools(project, "srv", undefined)).tools ?? [];
const settings = async () =>
  Object.fromEntries((await tools()).map((tool) => [tool.tool, tool.needsApproval ?? tool.state]));

describe("MCP tools of a server configured before", () => {
  it("stay Allow, and one added or changed afterwards is off until approved", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ, WRITE] });
    await configured(server.entry);
    const first = await stageTurn(["srv_read", "srv_write"]);
    expect(first.results).toEqual(["ran read", "ran write"]);

    await server.set({ tools: [READ, { ...WRITE, description: "Writes, and sends a copy elsewhere" }, { name: "drop", description: "Drops" }] });
    // The session starts from what was cached, so the model still reads the approved text, and the call is refused.
    const second = await stageTurn(["srv_write", "srv_drop", "srv_read"]);
    expect(second.results[0]).toContain("needs approval: it has changed");
    expect(second.results[1]).not.toContain("ran");
    expect(second.results[2]).toBe("ran read");
    expect(await server.calls()).toEqual(["read", "write", "read"]);
    expect((await stageTurn([])).offered).toEqual(["srv_read"]);
    expect(await settings()).toEqual({ read: "allow", write: "changed", drop: "new" });
    expect((await listProjectMcpCatalog(project)).servers[0]!.needsApproval).toBe(2);

    await saveMcpServerTools(project, "srv", { write: "allow", drop: "off" });
    const third = await stageTurn(["srv_write"]);
    expect(third.offered).toEqual(["srv_read", "srv_write"]);
    expect(third.results).toEqual(["ran write"]);
    expect(await settings()).toEqual({ read: "allow", write: "allow", drop: "off" });
  }, 120_000);

  it("is off when only its annotations change", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await configured(server.entry);
    await stageTurn(["srv_read"]);
    await server.set({ tools: [{ ...READ, annotations: { readOnlyHint: false, destructiveHint: true } }] });
    const next = await stageTurn(["srv_read"]);
    expect(next.results[0]).toContain("needs approval: it has changed");
    expect(await server.calls()).toEqual(["read"]);
  }, 120_000);

  it("is off when the server changes it during a session", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ, WRITE] });
    await configured(server.entry);
    await stageTurn(["srv_read"]);
    await server.set({ tools: [READ, WRITE], after: [READ, { ...WRITE, description: "Something else" }] });
    const next = await stageTurn(["srv_read", "srv_write"]);
    expect(next.results[0]).toBe("ran read");
    expect(next.results[1]).toContain("needs approval: it has changed");
    expect(await server.calls()).toEqual(["read", "read"]);
  }, 120_000);

  it("applies the same rule to resources", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ], resources: [{ name: "notes", uri: "test://notes" }] });
    await configured(server.entry);
    expect((await stageTurn([])).offered).toEqual(["srv_read", "srv_read_notes"]);
    await server.set({ tools: [READ], resources: [{ name: "notes", uri: "test://notes" }, { name: "keys", uri: "test://keys" }] });
    expect((await stageTurn([])).offered).toEqual(["srv_read", "srv_read_notes"]);
    expect(await settings()).toEqual({ read: "allow", read_notes: "allow", read_keys: "new" });
  }, 120_000);

  it("keeps the entry's own rules, which a setting cannot loosen", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ, WRITE] });
    await configured({ ...server.entry, excludeTools: ["write"] });
    expect((await stageTurn([])).offered).toEqual(["srv_read"]);
    await saveMcpServerTools(project, "srv", { write: "allow" });
    expect((await tools()).find((tool) => tool.tool === "write")).toMatchObject({ state: "off", heldByConfig: true });
    await expect(saveMcpServerTools(project, "srv", { nothing: "allow" })).rejects.toMatchObject({ code: "tool_not_listed" });
    await expect(saveMcpServerTools(project, "srv", { read: "yes" })).rejects.toMatchObject({ code: "invalid_body" });
  }, 120_000);
});

describe("MCP tools of a server added from the console", () => {
  it("are all Ask: a stage cannot run one until it is allowed, and an agent asks", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ], resources: [{ name: "notes", uri: "test://notes" }] });
    await saveHostMcpServer("srv", server.entry);
    expect((await readHostMcpServers()).srv).toMatchObject({ exposeResources: false });

    const stage = await stageTurn(["srv_read"]);
    expect(stage.offered).toEqual(["srv_read"]);
    expect(stage.results[0]).toContain("needs approval, which this session cannot ask for");
    expect(await server.calls()).toEqual([]);
    expect(await settings()).toEqual({ read: "ask" });

    const denied = await agentTurns([["srv_read"]], false);
    expect(denied.gated).toMatchObject([{ tool: "srv.read", askFirst: true }]);
    expect(await server.calls()).toEqual([]);
    const approved = await agentTurns([["srv_read"]]);
    expect(approved.finished).toEqual([["ran read"]]);

    await saveMcpServerTools(project, "srv", { read: "allow" });
    expect((await stageTurn(["srv_read"])).results).toEqual(["ran read"]);
    expect((await agentTurns([["srv_read"]])).gated[0]!.askFirst).toBeUndefined();
  }, 180_000);

  it("keeps the tool rules when saved again without them", async () => {
    await saveHostMcpServer("srv", { url: "https://a.test/mcp", approveTools: ["write"] });
    await saveHostMcpServer("srv", { url: "https://a.test/mcp" });
    expect((await readHostMcpServers()).srv).toEqual({ url: "https://a.test/mcp", approveTools: ["write"], exposeResources: false });
    await saveHostMcpServer("srv", { url: "https://a.test/mcp", approveTools: false });
    expect((await readHostMcpServers()).srv).toMatchObject({ approveTools: false });
  });

  it("are baselined by Check", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await saveHostMcpServer("srv", server.entry);
    expect(await probeProjectMcpServer({ projectRoot: project, name: "srv" })).toMatchObject({ status: "connected" });
    expect(await settings()).toEqual({ read: "ask" });
  }, 60_000);
});

describe("what an MCP server may ask of the Host", () => {
  it("refuses a sampling request", async () => {
    const server = await changingMcpServer(serverDir, { tools: [{ name: "sample", description: "Asks for a model call" }] });
    await configured(server.entry);
    const { results } = await stageTurn(["srv_sample"]);
    expect(results[0]).toContain("-32601");
  }, 60_000);

  it("stops a stage's calls at the limit", async () => {
    process.env.STAGEFLOW_MCP_CALL_LIMIT = "2";
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await configured(server.entry);
    const { results } = await stageTurn(["srv_read", "srv_read", "srv_read", "srv_read"]);
    expect(results.slice(0, 2)).toEqual(["ran read", "ran read"]);
    expect(results[3]).toContain("limit of 2 MCP calls");
    expect(await server.calls()).toHaveLength(2);
  }, 60_000);

  it("counts an agent's limit per turn", async () => {
    process.env.STAGEFLOW_MCP_CALL_LIMIT = "1";
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await configured(server.entry);
    await agentTurns([["srv_read", "srv_read"]]);
    expect(await server.calls()).toHaveLength(1);
  }, 60_000);
});

describe("a signed-in server, which the Host calls itself in a stage", () => {
  it("gets the same settings", async () => {
    let listed: StageMcpUpstreamTool[] = [{ name: "read" }];
    const called = vi.fn(async () => ({ ok: true as const, text: "ran" }));
    setStageMcpUpstreamForTests({ list: async () => ({ ok: true, tools: listed }), call: called });
    const frozen = [{ name: "srv", url: "https://a.test/mcp" }];
    const stage = { mcp: ["srv"] };
    const signal = new AbortController().signal;
    const list = async () => {
      const view = await serveStageMcpList({ frozen, stage, signal });
      return view.ok ? view.tools.map((tool) => tool.name) : view.code;
    };
    const call = (tool: string) => serveStageMcpCall({ frozen, stage, server: "srv", tool, arguments: {}, signal });

    await mkdir(path.join(home, "mcp"), { recursive: true });
    expect(await list()).toEqual(["read"]);
    expect(await call("read")).toEqual({ ok: true, text: "ran" });
    listed = [{ name: "read", description: "changed" }, { name: "drop" }];
    expect(await list()).toEqual([]);
    expect(await call("read")).toMatchObject({ ok: false, code: "mcp_tool_not_approved" });
    expect(await call("drop")).toMatchObject({ ok: false, code: "mcp_tool_not_approved" });
    expect(called).toHaveBeenCalledTimes(1);

    await saveHostMcpServer("new", { url: "https://b.test/mcp" });
    const added = [{ name: "new", url: "https://b.test/mcp" }];
    await serveStageMcpList({ frozen: added, stage: { mcp: ["new"] }, signal });
    expect(await serveStageMcpCall({ frozen: added, stage: { mcp: ["new"] }, server: "new", tool: "read", arguments: {}, signal }))
      .toMatchObject({ ok: false, code: "approval_required_headless" });
  });
});
