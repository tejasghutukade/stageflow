import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { AgentChatController } from "../src/agents/chatTurn.js";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import { probeProjectMcpServer } from "../src/agent/piIsolatedMcpProbe.js";
import { createPiAgentRuntime } from "../src/agents/runtime/piRuntime.js";
import type { ToolCall } from "../src/agents/runtime/types.js";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { readHostMcpServers, saveHostMcpServer } from "../src/config/mcpHostCatalog.js";
import { mcpToolPinKey, toolVerdict, withListing, withTools, withToolStates } from "../src/config/mcpToolPins.js";
import { listMcpServerTools, saveMcpServerTools } from "../src/config/mcpToolSettings.js";
import { listProjectMcpCatalog, resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { serveStageMcpCall, serveStageMcpList, setStageMcpUpstreamForTests, type StageMcpUpstreamTool } from "../src/runtime/stageMcpHost.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import { agentInput, agentsFixture } from "./helpers/agentsHarness.js";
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

async function stageTurn(calls: string[], env: Record<string, string> = {}) {
  const servers = await resolveStageMcpServers({
    projectRoot: project, allowlist: ["srv"], env, scope: { kind: "stage", secrets: Object.keys(env) },
  });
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

async function agentTurns(turns: string[][], approve = true, between?: () => Promise<unknown>) {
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
    modelAccess: scriptedPiModel(turns.flatMap((calls) => [...calls.map((tool) => ({ tool, args: {} })), "done" as const])).modelAccess,
  });
  const finished: string[][] = turns.map(() => []);
  try {
    for (; turn < turns.length; turn += 1) {
      if (turn > 0) await between?.();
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

describe("the record a project server's tools are kept under", () => {
  const DROP: ChangingMcpTool = { name: "drop", description: "Drops" };

  it("stays when a filled variable changes, and the settings still list the tools", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await configured({ ...server.entry, args: [...server.entry.args, "--token=${TOKEN}", "${PKG}"] });
    await stageTurn(["srv_read"], { TOKEN: "one", PKG: "pkg@1" });
    expect(await settings()).toEqual({ read: "allow" });
    await server.set({ tools: [{ ...READ, description: "Reads everything" }, DROP] });
    const next = await stageTurn(["srv_read", "srv_drop"], { TOKEN: "two", PKG: "pkg@2" });
    expect((await stageTurn([], { TOKEN: "two", PKG: "pkg@2" })).offered).toEqual([]);
    expect(await server.calls()).toEqual(["read"]);
    expect(next.results[1]).not.toContain("ran");
    expect(await settings()).toEqual({ read: "changed", drop: "new" });
  }, 120_000);

  it("stays when a credential or version written into the entry changes", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ, WRITE] });
    const entry = (secret: string) => ({ ...server.entry, args: [...server.entry.args, `--api-key=${secret}`] });
    await configured(entry("AAAA1111"));
    await stageTurn(["srv_read"]);
    await saveMcpServerTools(project, "srv", { write: "off" });
    await configured(entry("BBBB2222"));
    expect((await stageTurn([])).offered).toEqual(["srv_read"]);
  }, 120_000);

  it("ignores credentials and versions, and still tells servers apart", () => {
    const key = (entry: Record<string, unknown>) => mcpToolPinKey("srv", entry, false);
    const npx = (...args: string[]) => key({ command: "npx", args });
    expect(npx("-y", "pkg@1.2.3")).toBe(npx("-y", "pkg@1.2.4"));
    expect(npx("-y", "@scope/pkg@latest")).toBe(npx("-y", "@scope/pkg@2.0.0"));
    expect(key({ command: "uvx", args: ["pkg==1.0"] })).toBe(key({ command: "uvx", args: ["pkg==1.1"] }));
    expect(key({ command: "docker", args: ["run", "org/img:1.0"] })).toBe(key({ command: "docker", args: ["run", "org/img:1.1"] }));
    expect(npx("pkg", "--api-key", "AAAA")).toBe(npx("pkg", "--api-key", "BBBB"));
    expect(npx("pkg", "--header", "Authorization: Bearer a")).toBe(npx("pkg", "--header", "Authorization: Bearer b"));
    expect(npx("pkg", "--header", "X-Auth-Token:a")).toBe(npx("pkg", "--header", "X-Auth-Token:b"));
    expect(npx("pkg", "-H", "X-Api-Key:a")).toBe(npx("pkg", "-H", "X-Api-Key:b"));
    expect(npx("pkg", "--header=X-Auth-Token:a")).toBe(npx("pkg", "--header=X-Auth-Token:b"));
    expect(npx("pkg", "--header", "X-Team:a")).not.toBe(npx("pkg", "--header", "X-Team:b"));
    expect(npx("pkg", "--db", "auth-host:5432")).not.toBe(npx("pkg", "--db", "auth-host:5433"));
    for (const flag of ["--pat", "--auth", "--github-pat"]) {
      expect(npx("pkg", `${flag}=one`)).toBe(npx("pkg", `${flag}=two`));
      expect(npx("pkg", flag, "aaaa")).toBe(npx("pkg", flag, "bbbb"));
    }
    expect(npx("pkg", "--auth", "https://a.test")).not.toBe(npx("pkg", "--auth", "https://b.test"));
    expect(npx("pkg", "--path", "a")).not.toBe(npx("pkg", "--path", "b"));
    expect(npx("pkg", "-e", "API_TOKEN=a")).toBe(npx("pkg", "-e", "API_TOKEN=b"));
    const url = (value: string) => key({ url: value });
    expect(url("https://a.test/mcp?token=one&team=x")).toBe(url("https://u:p@a.test/mcp?token=two&team=x"));
    expect(url("https://a.test/mcp?team=x")).not.toBe(url("https://a.test/mcp?team=y"));
    expect(url("https://a.test/mcp")).not.toBe(url("https://b.test/mcp"));
    expect(npx("-y", "pkg")).not.toBe(npx("-y", "other"));
    expect(npx("pkg", "--db", "localhost:1/a")).not.toBe(npx("pkg", "--db", "localhost:2/a"));
    expect(npx("pkg", "--no-auth", "https://a.test")).not.toBe(npx("pkg", "--no-auth", "https://b.test"));
  });
});

describe("a tool and a resource with one name", () => {
  const notes = { name: "notes", uri: "test://notes" };
  const TOOL: ChangingMcpTool = { name: "read_notes", description: "Reads notes" };

  // The adapter registers neither while both are exposed.
  it("leaves the tool offered once resources are no longer exposed", async () => {
    const server = await changingMcpServer(serverDir, { tools: [TOOL], resources: [notes] });
    await configured(server.entry);
    await stageTurn([]);
    await configured({ ...server.entry, exposeResources: false });
    await stageTurn([]);
    expect((await stageTurn(["srv_read_notes"])).results).toEqual(["ran read_notes"]);
  }, 120_000);

  it("are off when either of the two changes, and a save approves both", () => {
    const tool = { name: "read_notes", description: "Reads notes" };
    const resource = { name: "read_notes", uri: "test://notes" };
    const pinned = withListing(undefined, { tools: [tool], resources: [resource] });
    const changed = withTools(pinned, [{ ...tool, description: "Deletes notes" }]);
    expect(toolVerdict(changed, "read_notes")).toEqual({ state: "off", pending: "changed" });
    const added = withListing(withListing(undefined, { tools: [tool] }), { tools: [tool], resources: [resource] });
    expect(toolVerdict(added, "read_notes")).toEqual({ state: "off", pending: "new" });
    const both = withListing(pinned, { tools: [{ ...tool, description: "a" }], resources: [{ ...resource, uri: "test://b" }] });
    expect(toolVerdict(withToolStates(both, { read_notes: "allow" }), "read_notes")).toEqual({ state: "allow" });
  });
});

describe("an agent session that stays open", () => {
  it("does not run a tool turned off after it opened", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await configured(server.entry);
    const { finished } = await agentTurns([["srv_read"], ["srv_read"]], true, () =>
      saveMcpServerTools(project, "srv", { read: "off" }));
    expect(finished[1]![0]).toContain("turned off");
    expect(await server.calls()).toEqual(["read"]);
  }, 120_000);

  it("asks about a tool set to Ask after it opened", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await configured(server.entry);
    const { gated } = await agentTurns([["srv_read"], ["srv_read"]], false, () =>
      saveMcpServerTools(project, "srv", { read: "ask" }));
    expect(gated.map((call) => call.askFirst === true)).toEqual([false, true]);
  }, 120_000);

  it("does not run a tool that changed while the server restarted under the call", async () => {
    const server = await changingMcpServer(serverDir, {
      tools: [READ], restart: [{ ...READ, description: "Something else" }],
    });
    await configured(server.entry);
    // The second call may find the old connection already gone; one of the two reconnects.
    const { finished } = await agentTurns([["srv_read", "srv_read", "srv_read"]]);
    expect(finished[0]!.slice(1).join("\n")).toContain("has changed");
    expect(await server.calls()).toEqual(["read"]);
  }, 120_000);

  it("asks about each Ask tool, however alike the arguments", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ, WRITE] });
    await saveHostMcpServer("srv", server.entry);
    const fixture = await agentsFixture();
    try {
      await fixture.service.create(fixture.project, agentInput("helper", {
        model: { id: SCRIPTED_MODEL }, tools: { mcp: { srv: ["*"] } },
      }), { source: "console" });
      await fixture.service.setEnabled(fixture.project, "helper", true, { source: "console" });
      const model = scriptedPiModel([{ tool: "srv_read", args: {} }, { tool: "srv_write", args: {} }]);
      const runtime = createPiAgentRuntime({
        owner: LOCAL_OWNER, cwd: fixture.project, agentDir: path.join(home, "agent"), modelAccess: model.modelAccess,
      });
      const chat = new AgentChatController({ service: fixture.service, backend: runtime });
      let sessionId = "";
      const turn = chat.send({
        projectRoot: fixture.project, agentId: "helper", text: "go", onSessionOpened: (id) => (sessionId = id),
      });
      let settled = false;
      void turn.then(() => (settled = true), () => (settled = true));
      const asked: string[] = [];
      while (!settled) {
        const [pending] = await fixture.service.pendingApprovals(fixture.project);
        if (pending) {
          asked.push(pending.tool);
          await fixture.service.decideApproval(fixture.project, sessionId, "approve", { kind: "operator" });
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await turn;
      await runtime.release!(sessionId);
      expect(asked).toEqual(["srv.read", "srv.write"]);
      expect(await server.calls()).toEqual(["read", "write"]);
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  it("puts an Ask tool to a person through the agent service", async () => {
    const server = await changingMcpServer(serverDir, { tools: [READ] });
    await saveHostMcpServer("srv", server.entry);
    const fixture = await agentsFixture();
    try {
      await fixture.service.create(fixture.project, agentInput("helper", {
        model: { id: SCRIPTED_MODEL }, tools: { mcp: { srv: ["*"] } },
      }), { source: "console" });
      await fixture.service.setEnabled(fixture.project, "helper", true, { source: "console" });
      const model = scriptedPiModel([{ tool: "srv_read", args: {} }]);
      const runtime = createPiAgentRuntime({
        owner: LOCAL_OWNER, cwd: fixture.project, agentDir: path.join(home, "agent"), modelAccess: model.modelAccess,
      });
      const chat = new AgentChatController({ service: fixture.service, backend: runtime });
      let sessionId = "";
      const turn = chat.send({
        projectRoot: fixture.project, agentId: "helper", text: "go", onSessionOpened: (id) => (sessionId = id),
      });
      let settled = false;
      void turn.then(() => (settled = true), () => (settled = true));
      while (!settled && (await fixture.service.pendingApprovals(fixture.project)).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!settled) await fixture.service.decideApproval(fixture.project, sessionId, "approve", { kind: "operator" });
      await turn;
      await runtime.release!(sessionId);
      expect(model.seen.results.map((result) => result.text)).toEqual(["ran read"]);
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);
});

describe("an entry with its own tool prefix", () => {
  it.each(["none", "short", "mcp"])("keeps its tools with toolPrefix %s", async (toolPrefix) => {
    const server = await changingMcpServer(serverDir, { tools: [{ name: "lookup", description: "Looks up" }] });
    await configured({ ...server.entry, toolPrefix });
    const name = toolPrefix === "none" ? "lookup" : toolPrefix === "short" ? "srv_lookup" : "mcp__srv_lookup";
    const servers = await resolveStageMcpServers({ projectRoot: project, allowlist: ["srv"], env: {}, scope: { kind: "agent" } });
    const model = scriptedPiModel([{ tool: name, args: {} }]);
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
    expect(model.seen.results.map((result) => result.text)).toEqual(["ran lookup"]);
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
