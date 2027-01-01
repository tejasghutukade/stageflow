import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { loadHostConfig } from "../src/config/hostConfig.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { okEnvelope } from "./helpers/envelopes.js";
import {
  agentDefinition,
  ALICE,
  BOB,
  caller,
  HOST_OWNER,
  mcpAs,
  poll,
  project,
  resolveOwner,
  runCleanups,
  startHost,
} from "./helpers/multiOwnerHost.js";

const DISABLED = "STAGEFLOW_DISABLED_CAPABILITIES";
const NEW_IDS = ["host_settings", "host_maintenance", "usage_data", "skill_install"] as const;

const ROUTES: Record<(typeof NEW_IDS)[number], Array<[string, string]>> = {
  host_settings: [["POST", "/api/settings"]],
  host_maintenance: [
    ["GET", "/api/update"],
    ["POST", "/api/update/check"],
    ["GET", "/api/update/preflight?version=1.0.0"],
    ["POST", "/api/update/apply"],
    ["POST", "/api/update/cancel"],
    ["POST", "/api/update/skip"],
    ["PUT", "/api/update/settings"],
    ["POST", "/api/backup"],
    ["GET", "/api/backup/any.tar.gz"],
    ["GET", "/api/archive"],
    ["POST", "/api/archive"],
    ["POST", "/api/restore"],
  ],
  usage_data: [
    ["GET", "/api/telemetry"],
    ["PUT", "/api/telemetry"],
    ["POST", "/api/telemetry/reset-id"],
  ],
  skill_install: [
    ["POST", "/api/skills/install"],
    ["POST", "/api/skills/any/doctor"],
  ],
};

const HOST_FIGURES = [
  "disk",
  "artifact_store",
  "stageflow_home",
  "toolchain",
  "egress",
  "proxy",
  "store_filesystem",
  "config",
  "cache",
  "container",
  "activeCount",
  "maxConcurrent",
  "slotsAvailable",
  "queuedCount",
  "activeStageProcesses",
  "maxActiveStageProcesses",
];

afterEach(async () => {
  vi.unstubAllEnvs();
  await runCleanups();
});

async function running(options: Parameters<typeof startHost>[3] = {}) {
  vi.stubEnv("STAGEFLOW_MCP_STATELESS", "1");
  const root = await project("sf-host-actions-");
  const host = await startHost(root, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, ...options });
  return { host, root, call: caller(host, HOST_OWNER) };
}

const refused = (capability: string) => ({ status: 403, body: { code: "capability_disabled", capability } });

describe("Host-action capabilities", () => {
  it("accepts the four ids and still stops on an unknown one", () => {
    const config = loadHostConfig({ env: { [DISABLED]: NEW_IDS.join(",") }, configFilePath: null });
    expect(config.disabledCapabilities).toEqual(NEW_IDS);
    expect(() => loadHostConfig({ env: { [DISABLED]: "host_settings,nope" }, configFilePath: null })).toThrow(/unknown capability "nope"/);
  });

  it.each(NEW_IDS)("%s refuses its routes for every caller and is reported", async (id) => {
    const { host, call } = await running();
    vi.stubEnv(DISABLED, id);
    for (const owner of [HOST_OWNER, ALICE]) {
      for (const [method, route] of ROUTES[id]) {
        const result = await caller(host, owner)(method, route, method === "GET" ? undefined : {});
        expect(result, `${owner.id} ${method} ${route}`).toMatchObject(refused(id));
      }
    }
    const info = await call("GET", "/api/host-info");
    expect(info.body.capabilities).toContainEqual({ id, available: false, reason: "disabled_by_host" });
  });

  it("refuses none of those routes with nothing disabled", async () => {
    const { call } = await running();
    for (const [method, route] of Object.values(ROUTES).flat()) {
      // Apply, cancel and restore act on the machine running the test.
      if (/apply|cancel|restore|backup$|archive$|check$/.test(route) && method !== "GET") continue;
      const result = await call(method, route, method === "GET" ? undefined : {});
      expect(result.body.code, `${method} ${route}`).not.toBe("capability_disabled");
    }
    const settings = await call("GET", "/api/settings");
    expect(settings.body.maxConcurrent).toEqual(expect.any(Number));
    const health = await call("GET", "/api/health");
    for (const field of ["disk", "stageflow_home", "toolchain", "egress", "maxConcurrent", "slotsAvailable", "activeCount"]) {
      expect(health.body, field).toHaveProperty(field);
    }
    expect(health.body.capacity.global).toHaveProperty("maxConcurrent");
    expect(health.body.capacity).toHaveProperty("per_project");
  });

  it("host_settings drops maxConcurrent from GET /api/settings", async () => {
    const { call } = await running();
    vi.stubEnv(DISABLED, "host_settings");
    const settings = await call("GET", "/api/settings");
    expect(settings.status).toBe(200);
    expect(settings.body).not.toHaveProperty("maxConcurrent");
    expect(settings.body).toHaveProperty("binding");
  });

  it("host_maintenance drops Host figures from /api/health and the MCP health tool", async () => {
    const { host, call } = await running();
    vi.stubEnv(DISABLED, "host_maintenance");
    const health = await call("GET", "/api/health");
    const tool = await mcpAs(host, HOST_OWNER, "list_catalog", { kind: "health" });
    for (const body of [health.body, tool.payload]) {
      for (const field of HOST_FIGURES) expect(body, field).not.toHaveProperty(field);
      expect(body.activeRunIds).toEqual([]);
      expect(body.version).toEqual(expect.any(String));
    }
    expect(health.body.capacity).toEqual({ global: { activeRunIds: [] } });
  });

  it("never lists another owner's run ids in health, whatever is disabled", async () => {
    const wait = { type: "wait_then_emit" as const, waitRequests: [{ id: "q", kind: "free_text", message: "Go?" }], envelope: okEnvelope("write") };
    const { host, call } = await running({ agent: scriptedFakeAgent([wait, wait]) });
    const runs = new Map<string, string>();
    for (const owner of [ALICE, BOB]) {
      const root = await project(`sf-host-actions-${owner.id}-`);
      await writeFile(path.join(root, "one.pipeline.yaml"), "id: one\nmodel: anthropic/claude-sonnet-4-5\nstages:\n  - id: write\n    system_prompt: Write.\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n");
      await writeFile(path.join(root, "one.task.yaml"), "id: one\ngoal: One\n");
      const as = caller(host, owner);
      expect((await as("POST", "/api/projects", { project_root: root })).status).toBe(200);
      const started = await as("POST", "/api/runs", { task: "one.task.yaml", pipeline: "one.pipeline.yaml", project_root: root });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      runs.set(owner.id, started.body.runId as string);
    }
    await poll(async () => (await call("GET", "/api/health")).body.activeCount === 2, "both runs active");
    for (const disabled of ["", "host_maintenance"]) {
      vi.stubEnv(DISABLED, disabled);
      for (const [owner, expected] of [[ALICE, [runs.get("alice")]], [BOB, [runs.get("bob")]], [HOST_OWNER, []]] as const) {
        const health = (await caller(host, owner)("GET", "/api/health")).body;
        const tool = (await mcpAs(host, owner, "list_catalog", { kind: "health" })).payload;
        expect(health.activeRunIds, owner.id).toEqual(expected);
        expect(health.capacity.global.activeRunIds, owner.id).toEqual(expected);
        expect(tool.activeRunIds, owner.id).toEqual(expected);
      }
    }
  });

  it("a refused start never names another owner's run, and gives no slot figures with host_maintenance off", async () => {
    vi.stubEnv("STAGEFLOW_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("STAGEFLOW_MAX_QUEUED", "0");
    const wait = { type: "wait_then_emit" as const, waitRequests: [{ id: "q", kind: "free_text", message: "Go?" }], envelope: okEnvelope("write") };
    const { host, call } = await running({ agent: scriptedFakeAgent([wait]) });
    const roots = new Map<string, string>();
    for (const owner of [ALICE, BOB]) {
      const root = await project(`sf-host-busy-${owner.id}-`);
      await writeFile(path.join(root, "one.pipeline.yaml"), "id: one\nmodel: anthropic/claude-sonnet-4-5\nstages:\n  - id: write\n    system_prompt: Write.\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n");
      await writeFile(path.join(root, "one.task.yaml"), "id: one\ngoal: One\n");
      expect((await caller(host, owner)("POST", "/api/projects", { project_root: root })).status).toBe(200);
      roots.set(owner.id, root);
    }
    const body = (owner: string) => ({ task: "one.task.yaml", pipeline: "one.pipeline.yaml", project_root: roots.get(owner) });
    const held = await caller(host, ALICE)("POST", "/api/runs", body("alice"));
    expect(held.status, JSON.stringify(held.body)).toBeLessThan(300);
    await poll(async () => (await call("GET", "/api/health")).body.activeCount === 1, "run active");

    for (const disabled of ["", "host_maintenance"]) {
      vi.stubEnv(DISABLED, disabled);
      const rest = await caller(host, BOB)("POST", "/api/runs", body("bob"));
      const tool = await mcpAs(host, BOB, "start_run", { task_path: "one.task.yaml", pipeline: "one.pipeline.yaml", project_root: roots.get("bob") });
      expect(rest).toMatchObject({ status: 409, body: { code: "busy_capacity", activeRunIds: [] } });
      expect(tool).toMatchObject({ isError: true, payload: { code: "busy_capacity", activeRunIds: [] } });
      for (const refusal of [rest.body, tool.payload]) {
        expect(JSON.stringify(refusal)).not.toContain(held.body.runId);
        if (disabled === "") {
          expect(refusal).toMatchObject({ activeCount: 1, maxConcurrent: 1 });
        } else {
          expect(refusal).not.toHaveProperty("activeCount");
          expect(refusal).not.toHaveProperty("maxConcurrent");
          expect(refusal.error).toBe("Capacity full");
        }
      }
      const own = await caller(host, ALICE)("POST", "/api/runs", body("alice"));
      expect(own.body.activeRunIds).toEqual([held.body.runId]);
    }
  });

  it("browser_sessions refuses the live-view routes and turning an agent's browser on", async () => {
    const { host, root, call } = await running();
    const live = "/api/runs/none/stages/s/live-view";
    const query = `?project_root=${encodeURIComponent(root)}`;
    expect((await call("POST", "/api/projects", { project_root: root })).status).toBe(200);
    const tools = { browser: true };
    const before = await call("POST", `/api/agents${query}`, { definition: agentDefinition(HOST_OWNER, { id: "had", tools }) });
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    vi.stubEnv(DISABLED, "browser_sessions");
    expect((await call("GET", "/api/browser/profiles"))).toMatchObject(refused("browser_sessions"));
    for (const [method, suffix] of [["POST", "/ticket"], ["GET", "/events"], ["GET", "/viewer"], ["POST", "/input"], ["POST", "/dialog"], ["POST", "/reopen-tab"], ["POST", "/navigate"]] as const) {
      expect(await call(method, `${live}${suffix}`, method === "GET" ? undefined : {}), `${method} ${suffix}`).toMatchObject(refused("browser_sessions"));
    }
    const created = await call("POST", `/api/agents${query}`, { definition: agentDefinition(HOST_OWNER, { id: "fresh", tools }) });
    expect(created, JSON.stringify(created.body)).toMatchObject(refused("browser_sessions"));
    const tool = await mcpAs(host, HOST_OWNER, "save_agent", { mode: "create", definition: agentDefinition(HOST_OWNER, { id: "fresh", tools }) });
    expect(tool).toMatchObject({ isError: true, payload: { code: "capability_disabled", capability: "browser_sessions" } });
    // An agent that already had it can still be edited.
    const kept = await call("POST", `/api/agents/had/save${query}`, { baseRevision: 1, definition: agentDefinition(HOST_OWNER, { id: "had", tools, name: "Renamed" }) });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  });
});
