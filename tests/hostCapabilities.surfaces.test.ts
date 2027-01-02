import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { loadHostConfig } from "../src/config/hostConfig.js";
import { unavailableStageCapability } from "../src/server/hostCapabilities.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  agentDefinition,
  ALICE,
  caller,
  HOST_OWNER,
  mcpAs,
  memoryStores,
  poll,
  project,
  resolveOwner,
  runCleanups,
  startHost,
} from "./helpers/multiOwnerHost.js";

const DISABLED = "STAGEFLOW_DISABLED_CAPABILITIES";
const IDS = ["channel_connections", "evals", "consumer_identity", "a2a", "public_inbound", "github_polling"] as const;
const KEY = "0".repeat(32);

const ROUTES: Record<(typeof IDS)[number], Array<[string, string]>> = {
  channel_connections: [
    ["GET", "/api/connections"],
    ["POST", "/api/connections"],
    ["GET", "/api/connections/meta"],
    ["POST", "/api/connections/test"],
    ["PATCH", "/api/connections/c"],
    ["DELETE", "/api/connections/c"],
    ["POST", "/api/agent-inbound/c"],
  ],
  evals: [
    ["GET", "/api/evals"],
    ["POST", "/api/evals"],
    ["GET", "/api/evals/e"],
    ["POST", "/api/evals/e/runs"],
    ["GET", "/api/datasets"],
    ["POST", "/api/datasets"],
    ["GET", "/api/eval-runs"],
    ["GET", "/api/eval-compare"],
    ["GET", "/api/eval-engine"],
  ],
  consumer_identity: [
    ["GET", "/api/identity/connections"],
    ["GET", "/api/identity/setup"],
    ["POST", "/api/public/chat/slug/admission"],
    ["POST", "/api/public/chat/slug/oidc/start"],
    ["GET", "/api/public/chat/slug/oidc/callback"],
    ["GET", "/api/public/chat/slug/step-up"],
  ],
  a2a: [
    ["GET", "/api/a2a/status"],
    ["GET", "/api/a2a/callers"],
    ["POST", "/api/a2a/enable"],
    ["POST", "/api/a2a/publications"],
    ["POST", "/a2a"],
    ["GET", "/a2a/contracts/p"],
    ["POST", `/a2a-owners/${KEY}/a2a`],
    ["GET", "/.well-known/agent-card.json"],
  ],
  public_inbound: [
    ["POST", "/api/triggers/t/webhook"],
    ["POST", "/api/agent-inbound/c"],
    ["POST", `/api/agent-inbound/${KEY}/c`],
    ["GET", "/api/public/chat/slug"],
    ["POST", "/api/public/chat/slug/threads"],
  ],
  github_polling: [],
};

const TOOLS: Partial<Record<(typeof IDS)[number], Array<[string, Record<string, unknown>]>>> = {
  channel_connections: [
    ["get_connection", {}],
    ["save_connection", { mode: "create", id: "c", provider: "slack" }],
    ["test_connection", { id: "c", provider: "slack" }],
    ["remove_connection", { id: "c" }],
    ["validate", { kind: "connection_recipient", id: "c", to: "x" }],
  ],
  evals: [
    ["get_eval", {}],
    ["get_eval_run", {}],
    ["run_eval", { eval_id: "e" }],
    ["save_dataset", { mode: "create", name: "d", cases: [] }],
    ["delete_eval_run", { eval_run_id: "r" }],
    ["validate", { kind: "eval", eval_id: "e" }],
  ],
};

const refused = (capability: string) => ({ status: 403, body: { code: "capability_disabled", capability } });
const toolRefused = (capability: string) => ({ isError: true, payload: { code: "capability_disabled", capability } });

afterEach(async () => {
  vi.unstubAllEnvs();
  await runCleanups();
});

const PIPELINE =
  "id: one\nmodel: anthropic/claude-sonnet-4-5\nstages:\n  - id: write\n    system_prompt: Write.\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n";

async function catalog(): Promise<string> {
  const root = await project("sf-surfaces-");
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n");
  for (const dir of ["pipelines", "tasks", "triggers"]) await mkdir(path.join(root, dir));
  await writeFile(path.join(root, "pipelines", "one.pipeline.yaml"), PIPELINE);
  await writeFile(path.join(root, "tasks", "one.task.yaml"), "id: one\ngoal: One\n");
  return root;
}

async function running(options: { timers?: MemoryTimerStore; agents?: MemoryAgentStore; root?: string; connections?: string } = {}) {
  vi.stubEnv("STAGEFLOW_MCP_STATELESS", "1");
  const root = options.root ?? (await catalog());
  const timers = options.timers ?? new MemoryTimerStore();
  const agents = options.agents ?? new MemoryAgentStore();
  const config = new MemoryHostConfigStore();
  if (options.connections !== undefined) await config.put(HOST_OWNER, "connections", options.connections, { expected: undefined });
  const host = await startHost(root, agents, timers, {
    resolveOwner,
    ...(options.connections !== undefined ? { stores: { ...memoryStores(await project("sf-surfaces-ws-"), agents, timers), config } } : {}),
  });
  const call = caller(host, HOST_OWNER);
  expect((await call("POST", "/api/projects", { project_root: root })).status).toBe(200);
  return { host, root, call, timers, config };
}

const trigger = (id: string, source: string, config: Record<string, unknown> = {}, match?: Record<string, unknown>) => ({
  id,
  pipeline: "one",
  task: "one",
  kind: "event",
  directory: "triggers",
  enabled: true,
  event: { source, config, ...(match ? { match } : {}) },
});

const SAVED = [
  ["public_inbound", trigger("hook", "webhook", { secretRef: "env:HOOK_SECRET" })],
  ["github_polling", trigger("pulls", "github.pull_request", { repo: "acme/widgets" }, { action: "opened" })],
  ["inbound_email", trigger("mail", "email.message", { secretRef: "env:MAIL_PASSWORD", host: "imap.example.com", port: 993, user: "a@example.com" })],
] as const;

describe("surface capabilities", () => {
  it("accepts the six ids", () => {
    const config = loadHostConfig({ env: { [DISABLED]: IDS.join(",") }, configFilePath: null });
    expect(config.disabledCapabilities).toEqual(IDS);
  });

  it.each(IDS)("%s refuses its routes and tools and is reported", async (id) => {
    vi.stubEnv(DISABLED, id);
    const { host, call } = await running();
    for (const owner of [HOST_OWNER, ALICE]) {
      for (const [method, route] of ROUTES[id]) {
        const result = await caller(host, owner)(method, route, method === "GET" ? undefined : {});
        expect(result, `${owner.id} ${method} ${route}`).toMatchObject(refused(id));
      }
    }
    for (const [name, args] of TOOLS[id] ?? []) {
      expect(await mcpAs(host, HOST_OWNER, name, args), name).toMatchObject(toolRefused(id));
    }
    const info = await call("GET", "/api/host-info");
    expect(info.body.capabilities).toContainEqual({ id, available: false, reason: "disabled_by_host" });
  });

  it("refuses none of those routes or tools with nothing disabled", async () => {
    const { host, call } = await running();
    for (const [method, route] of Object.values(ROUTES).flat()) {
      const result = await call(method, route, method === "GET" ? undefined : {}).catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
      expect(result.body.code, `${method} ${route}`).not.toBe("capability_disabled");
    }
    for (const [name, args] of Object.values(TOOLS).flat()) {
      expect((await mcpAs(host, HOST_OWNER, name, args)).payload?.code, name).not.toBe("capability_disabled");
    }
  });

  it.each(SAVED)("%s refuses saving its trigger over the API and MCP", async (id, body) => {
    vi.stubEnv(DISABLED, id);
    const { host, root, call } = await running();
    const created = await call("POST", "/api/triggers", { ...body, project_root: root, secret: "s3cret" });
    expect(created, JSON.stringify(created.body)).toMatchObject(refused(id));
    const { directory, ...rest } = body;
    const tool = await mcpAs(host, HOST_OWNER, "save_trigger", { mode: "create", ...rest, directory, project_root: root });
    expect(tool, JSON.stringify(tool.payload)).toMatchObject(toolRefused(id));
    await expect(readFile(path.join(root, "triggers", `${body.id}.trigger.yaml`))).rejects.toThrow();

    // Replacing an ordinary trigger with one of this kind is refused too.
    const manual = await call("POST", "/api/triggers", { id: "plain", pipeline: "one", task: "one", kind: "manual", directory: "triggers", project_root: root });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);
    const put = await call("PUT", "/api/triggers/plain", { pipeline: "one", task: "one", kind: "event", event: body.event, enabled: true });
    expect(put, JSON.stringify(put.body)).toMatchObject(refused(id));
    const update = await mcpAs(host, HOST_OWNER, "save_trigger", { mode: "update", id: "plain", pipeline: "one", task: "one", kind: "event", event: body.event, enabled: true });
    expect(update, JSON.stringify(update.payload)).toMatchObject(toolRefused(id));
  });

  it("keeps saved triggers through an off-then-on cycle, inactive and unfired while off", async () => {
    vi.stubEnv("HOOK_SECRET", "h".repeat(32));
    const { host, root, call } = await running();
    for (const [, body] of SAVED) {
      const created = await call("POST", "/api/triggers", { ...body, project_root: root });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
    }
    const files = () => Promise.all(SAVED.map(([, body]) => readFile(path.join(root, "triggers", `${body.id}.trigger.yaml`), "utf8")));
    const before = await files();

    vi.stubEnv(DISABLED, SAVED.map(([id]) => id).join(","));
    const listed = (await call("GET", "/api/triggers")).body.triggers as Array<Record<string, any>>;
    for (const [id, body] of SAVED) {
      const status = listed.find((t) => t.id === body.id)!.adapter_status;
      expect(status, body.id).toMatchObject({ state: "inactive", capability: id });
      expect(await call("POST", `/api/triggers/${body.id}/fire`, {}), body.id).toMatchObject(refused(id));
      expect(await mcpAs(host, HOST_OWNER, "fire_trigger", { id: body.id }), body.id).toMatchObject(toolRefused(id));
      expect(await call("PATCH", `/api/triggers/${body.id}`, { enabled: true }), body.id).toMatchObject(refused(id));
    }
    const tool = await mcpAs(host, HOST_OWNER, "get_trigger", { id: "pulls" });
    expect(tool.payload.adapter_status).toMatchObject({ state: "inactive" });
    expect(await files()).toEqual(before);
    // Switching one off is still allowed.
    expect((await call("PATCH", "/api/triggers/pulls", { enabled: false })).status).toBe(200);

    vi.stubEnv(DISABLED, "");
    expect((await call("PATCH", "/api/triggers/pulls", { enabled: true })).status).toBe(200);
    const restored = (await call("GET", "/api/triggers")).body.triggers as Array<Record<string, any>>;
    for (const [, body] of SAVED) {
      expect(restored.find((t) => t.id === body.id)!.adapter_status.state, body.id).not.toBe("inactive");
    }
    const fired = await call("POST", "/api/triggers/hook/fire", {});
    expect(fired.status, JSON.stringify(fired.body)).toBe(202);
  });

  it("does not poll a saved GitHub trigger while github_polling is off", async () => {
    const root = await catalog();
    await writeFile(path.join(root, "triggers", "pulls.trigger.yaml"), "id: pulls\npipeline: one\ntask: one\nkind: event\nenabled: true\nevent:\n  source: github.pull_request\n  config: { repo: acme/widgets }\n  match: { action: opened }\n");
    const timers = new MemoryTimerStore();
    const set = vi.spyOn(timers, "set");
    const polls = () => set.mock.calls.map(([timer]) => timer.timerId).filter((id) => id.startsWith("trigger.github_poll:"));

    vi.stubEnv(DISABLED, "github_polling");
    const off = await running({ root, timers });
    expect(polls()).toEqual([]);
    await off.host.close();

    vi.stubEnv(DISABLED, "");
    await running({ root, timers });
    await poll(async () => polls().length > 0, "poll timer set again");
  });

  it("channel_connections fails validation of a stage that sends over a connection", async () => {
    const stage = { model: "anthropic/claude-sonnet-4-5", backend: "pi", channels: [{ connection: "c", to: "x" }] };
    expect(unavailableStageCapability(stage, {})).toBeUndefined();
    expect(unavailableStageCapability(stage, { [DISABLED]: "channel_connections" })).toBe("channel_connections");
  });

  it("public_inbound and channel_connections refuse newly giving an agent web chat or a channel, and keep saved ones", async () => {
    const agents = new MemoryAgentStore();
    const { host, root, call } = await running({ agents });
    const query = `?project_root=${encodeURIComponent(root)}`;
    const grants = { web_chat: { enabled: true }, channel: { connection_id: "c1", allow_from: ["a@example.com"] } };
    const had = await call("POST", `/api/agents${query}`, { definition: agentDefinition(HOST_OWNER, { id: "had", ...grants }) });
    expect(had.status, JSON.stringify(had.body)).toBe(201);
    const url = async () => ((await call("GET", `/api/agents${query}`)).body.agents as Array<Record<string, any>>).find((a) => a.id === "had")!.webChatUrl;
    expect(await url()).toBe(`/chat/${had.body.definition.web_chat.slug}`);

    for (const [id, grant] of [["public_inbound", { web_chat: grants.web_chat }], ["channel_connections", { channel: grants.channel }]] as const) {
      vi.stubEnv(DISABLED, id);
      const definition = agentDefinition(HOST_OWNER, { id: "fresh", ...grant });
      expect(await call("POST", `/api/agents${query}`, { definition }), id).toMatchObject(refused(id));
      expect(await mcpAs(host, HOST_OWNER, "save_agent", { mode: "create", definition }), id).toMatchObject(toolRefused(id));
      const baseRevision = (await call("GET", `/api/agents/had${query}`)).body.agent.revision;
      const kept = await call("POST", `/api/agents/had/save${query}`, { baseRevision, definition: agentDefinition(HOST_OWNER, { id: "had", ...grants }) });
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    }

    vi.stubEnv(DISABLED, "");
    const saved = await url();
    expect(saved).toMatch(/^\/chat\//);
    vi.stubEnv(DISABLED, "public_inbound");
    expect(await url()).toBeNull();
    vi.stubEnv(DISABLED, "");
    expect(await url()).toBe(saved);
  });

  it("public_inbound off: a new agent that does not name web chat saves with it off over the API and MCP", async () => {
    vi.stubEnv(DISABLED, "public_inbound");
    const agents = new MemoryAgentStore();
    const { host, root, call } = await running({ agents });
    const query = `?project_root=${encodeURIComponent(root)}`;
    const definition = (id: string) => ({ ...agentDefinition(HOST_OWNER, { id }), web_chat: undefined });

    const api = await call("POST", `/api/agents${query}`, { definition: definition("over_api") });
    expect(api.status, JSON.stringify(api.body)).toBe(201);
    expect(api.body.definition.web_chat).toMatchObject({ enabled: false });
    expect(api.body.definition.web_chat.slug).toBeUndefined();

    const mcp = await mcpAs(host, HOST_OWNER, "save_agent", { mode: "create", definition: definition("over_mcp") });
    expect(mcp.isError, JSON.stringify(mcp.payload)).toBeFalsy();
    const saved = await call("GET", `/api/agents/over_mcp${query}`);
    expect(saved.body.definition.web_chat).toMatchObject({ enabled: false });
  });

  it("public_inbound refuses newly supplying a connection's webhook secret over the API and MCP", async () => {
    vi.stubEnv(DISABLED, "public_inbound");
    vi.stubEnv("SLACK_BOT", "xoxb-test");
    vi.stubEnv("MAIL_KEY", "am-test");
    // Disabled connections are edited without a live check.
    const yaml =
      "version: 1\nconnections:\n  - id: chat\n    provider: slack\n    enabled: false\n    config: {}\n    secrets: { botToken: env:SLACK_BOT }\n" +
      "  - id: mail\n    provider: agentmail\n    enabled: false\n    config: { inbox: a@agentmail.to }\n    secrets: { apiKey: env:MAIL_KEY }\n";
    const { host, call, config } = await running({ connections: yaml });

    for (const provider of ["slack", "telegram"]) {
      const body = { provider, id: `new-${provider}`, secrets: { botToken: "t", inboundSecret: "s" } };
      expect(await call("POST", "/api/connections", body), provider).toMatchObject(refused("public_inbound"));
      expect(await mcpAs(host, HOST_OWNER, "save_connection", { mode: "create", ...body }), provider).toMatchObject(toolRefused("public_inbound"));
    }
    const patch = { secrets: { inboundSecret: "s" } };
    expect(await call("PATCH", "/api/connections/chat", patch)).toMatchObject(refused("public_inbound"));
    expect(await mcpAs(host, HOST_OWNER, "save_connection", { mode: "update", id: "chat", ...patch })).toMatchObject(toolRefused("public_inbound"));
    expect(await config.get(HOST_OWNER, "connections")).toBe(yaml);

    // Everything else about the connection can still be saved, as can AgentMail's unused field.
    const renamed = await call("PATCH", "/api/connections/chat", { displayName: "Team chat", secrets: { botToken: "xoxb-new" } });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    const mail = await call("PATCH", "/api/connections/mail", patch);
    expect(mail.status, JSON.stringify(mail.body)).toBe(200);
  });

  it("a Host started with a2a and channel_connections off opens neither and leaves their files alone", async () => {
    const root = await catalog();
    const a2a = "version: 1\n";
    await writeFile(path.join(root, "a2a.yaml"), a2a);
    vi.stubEnv(DISABLED, "a2a,channel_connections,consumer_identity,evals");
    const { call } = await running({ root });
    expect((await call("GET", "/api/health")).status).toBe(200);
    expect(await readFile(path.join(root, "a2a.yaml"), "utf8")).toBe(a2a);
  });
});
