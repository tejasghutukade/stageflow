import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import type { StageHandle, StagePort, StageRunInput } from "../src/agent/port.js";
import { runStageViaOpen } from "../src/agent/port.js";
import { ownerA2aBasePath } from "../src/a2a/ownerEndpoints.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { channelProviders, registerChannelProvider } from "../src/channels/providers.js";
import { createTelegramProvider } from "../src/channels/providers/telegram.js";
import { MemoryDraftStore } from "../src/drafts/draftStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { MemoryMcpGrantStore } from "../src/config/memoryMcpGrantStore.js";
import { MemoryMailboxStore } from "../src/email/memoryMailboxStore.js";
import { type CreateHostOptions, type StageflowHost } from "../src/host/index.js";
import { MemoryIdentitySettingsStore } from "../src/identity/runtime.js";
import { MemoryIdentityStore } from "../src/identity/memoryStore.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { globalStageflowHome, resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { workspaceCatalogPath } from "../src/project/workspaceCatalog.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemorySendLedgerStore } from "../src/sends/memorySendLedgerStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  caller,
  mcpAs,
  memoryStores,
  onCleanup,
  OWNER_HEADER,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { fakeMcpServer } from "./helpers/fakeMcpServer.js";
import { startOrderApiFixture } from "./helpers/orderApiFixture.js";
import { withEnv } from "./helpers/withEnv.js";
import { mailServer } from "./fixtures/mailServers.js";

/** Telegram's API, answered here: no call leaves the machine. */
const realTelegram = channelProviders().find((provider) => provider.id === "telegram")!;
const fakeTelegram: typeof fetch = async () => Response.json({ ok: true, result: { id: 1, username: "test_bot" } });

/**
 * The Host's data and credential directory in these tests, and the only one `replaceDisk` empties: made here, so a
 * developer's own Stageflow home is never touched.
 */
let home: string;
const HOME_ENV = ["STAGEFLOW_HOME", "STAGEFLOW_CREDENTIAL_HOME", "PI_CODING_AGENT_DIR"] as const;
let priorEnv: Array<[string, string | undefined]> = [];

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "sf-disk-home-")));
  priorEnv = HOME_ENV.map((name) => [name, process.env[name]]);
  process.env.STAGEFLOW_HOME = home;
  process.env.STAGEFLOW_CREDENTIAL_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  await runCleanups();
  registerChannelProvider(realTelegram);
  for (const [name, value] of priorEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetGlobalStageflowHomeForTests();
  await rm(home, { recursive: true, force: true });
});

const ALL = {
  pipelineDefinitions: "store",
  taskDefinitions: "store",
  triggerDefinitions: "store",
  evalDefinitions: "store",
} as const;
const EVERY_SECOND = { cron: "* * * * * *" };
const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
const CASES = [{ id: "one", input: { text: "hello" } }];
const pipelineYaml = (id: string) =>
  `id: ${id}\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Say hello.\n` +
  "    io:\n      input:\n        schema:\n          type: object\n      output:\n        schema:\n          type: object\n";

function evalDefinition(id = "smoke"): Record<string, unknown> {
  return {
    version: 1,
    id,
    type: "capability",
    target: { kind: "stage", pipeline: "../pipelines/hello.pipeline.yaml", stage: "s" },
    dataset: "../datasets/smoke.dataset.jsonl",
    graders: [{ id: "shape", type: "schema" }],
  };
}

/** Stores that outlive a Host, and Hosts started on them, each with its own empty root directory. */
async function durable(options: Partial<CreateHostOptions> = ALL) {
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  const catalog = new MemoryCatalogDefinitionStore();
  const stores = { ...memoryStores(await scratch("sf-disk-ws-"), agents, timers), catalog };
  Object.assign(stores, options.stores);
  const start = async (root?: string): Promise<StageflowHost> =>
    startHost(root ?? (await project("sf-disk-host-")), agents, timers, { resolveOwner, ...options, stores });
  return { start, catalog };
}

/** A project that holds only a manifest, registered for `owner`. */
async function emptyProject(host: StageflowHost, owner: OwnerScope): Promise<string> {
  const root = await project("sf-disk-project-");
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
  await register(host, owner, root);
  return root;
}

async function register(host: StageflowHost, owner: OwnerScope, root: string): Promise<void> {
  expect((await caller(host, owner)("POST", "/api/projects", { project_root: root })).status).toBe(200);
}

async function saved(answer: Promise<{ status: number; body: Record<string, any> }>): Promise<Record<string, any>> {
  const { status, body } = await answer;
  expect([200, 201], JSON.stringify(body)).toContain(status);
  return body;
}

/** Saves one of each definition over HTTP, as the console does. */
async function saveAll(host: StageflowHost, owner: OwnerScope, root: string): Promise<void> {
  const call = caller(host, owner);
  await saved(call("PUT", "/api/catalog/file", {
    project_root: root,
    path: "pipelines/hello.pipeline.yaml",
    create: true,
    content: pipelineYaml("hello"),
  }));
  await saved(call("POST", "/api/tasks", { project_root: root, directory: "tasks", id: "work", goal: "Do the work." }));
  await saved(call("POST", "/api/triggers", {
    project_root: root, id: "tick", pipeline: "hello", task: "work", kind: "schedule", schedule: EVERY_SECOND,
  }));
  await saved(call("POST", "/api/datasets", { project_root: root, name: "smoke", cases: CASES }));
  await saved(call("POST", "/api/evals", { project_root: root, definition: evalDefinition() }));
}

/** Empties the test's Stageflow home and these project roots, as a new disk mounted at the same paths. */
async function replaceDisk(...roots: string[]): Promise<void> {
  expect(globalStageflowHome()).toBe(home);
  for (const dir of [home, ...roots]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  }
}

async function listed(host: StageflowHost, owner: OwnerScope, root: string) {
  const call = caller(host, owner);
  const [pipelines, tasks, triggers, evals, dataset] = await Promise.all([
    call("GET", `/api/pipelines${at(root)}`),
    call("GET", `/api/tasks${at(root)}`),
    call("GET", "/api/triggers"),
    call("GET", `/api/evals${at(root)}`),
    call("GET", `/api/datasets/smoke${at(root)}`),
  ]);
  const ids = (rows: Array<{ id: string }> | undefined) => (rows ?? []).map((row) => row.id);
  return {
    pipelines: ids(pipelines.body.pipelines),
    tasks: ids(tasks.body.tasks),
    triggers: ids(triggers.body.triggers),
    evals: ids(evals.body.items),
    dataset: dataset.status,
  };
}

/** #357: whatever a Host was given over its API is there again when only the stores are kept. */
describe("a Host started on the same stores with an empty disk", () => {
  it("has every saved definition, and its schedule fires", async () => {
    await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "100", SF_ENGINE: "next" }, async () => {
      const { start } = await durable();
      const first = await start();
      const root = await emptyProject(first, ALICE);
      await saveAll(first, ALICE, root);
      // The workspace catalog is under $STAGEFLOW_HOME and belongs to the Host owner.
      await saved(caller(first, HOST_OWNER)("PUT", "/api/catalog/file", {
        project_root: workspaceCatalogPath(), path: "shared.pipeline.yaml", create: true, content: pipelineYaml("shared"),
      }));
      await first.close();
      await replaceDisk(root);

      const second = await start();
      // Before any catalog request: nobody has to open the console for the schedule to fire.
      const before = new Set((await second.store.listRuns(ALICE)).map((run) => run.run_id));
      await poll(
        async () => (await second.store.listRuns(ALICE)).some((run) => run.pipeline_id === "hello" && !before.has(run.run_id)),
        "the schedule fires on the new disk",
      );
      expect(await listed(second, ALICE, root)).toEqual({
        pipelines: ["hello"], tasks: ["work"], triggers: ["tick"], evals: ["smoke"], dataset: 200,
      });
      const workspace = await caller(second, HOST_OWNER)("GET", `/api/pipelines${at(workspaceCatalogPath())}`);
      expect(workspace.body.pipelines.map((row: { id: string }) => row.id)).toContain("shared");
    });
  });

  it("still has a saved secret, and checks a webhook with it", async () => {
    await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", SF_ENGINE: "next" }, async () => {
      const { start } = await durable({ ...ALL, secrets: new MemorySecretSource() });
      const first = await start();
      const root = await emptyProject(first, ALICE);
      await saveAll(first, ALICE, root);
      await saved(caller(first, ALICE)("POST", "/api/triggers", {
        project_root: root, id: "hook", pipeline: "hello", task: "work", kind: "event",
        event: { source: "webhook", config: { header: "x-signature" } }, secret: "kept-hook-secret",
      }));
      await first.close();
      await replaceDisk(root);

      const second = await start();
      const deliver = (secret: string) => fetch(`${second.url}/api/triggers/hook/webhook${at(root)}`, {
        method: "POST",
        headers: { "content-type": "application/json", [OWNER_HEADER]: BOB.id, "x-signature": createHmac("sha256", secret).update("{}").digest("hex") },
        body: "{}",
      });
      expect((await deliver("another-secret")).status).toBe(401);
      expect((await deliver("kept-hook-secret")).status).toBe(201);
    });
  });
});

describe("a Host with a drafts store, started again on an empty disk", () => {
  it("has each owner's Workshop chat, build, autosave, Guide thread, Agent Author session and Workshop model", async () => {
    await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
      const { start } = await durable({ stores: { drafts: new MemoryDraftStore() } });
      const first = await start();
      const root = await emptyProject(first, ALICE);
      const alice = caller(first, ALICE);
      const draft = { pipeline: { id: "kept", stages: [] } };
      await saved(alice("POST", "/api/workshop/sessions", { id: "chat" }));
      await saved(alice("POST", "/api/workshop/builds", { id: "built", draft, projectRoot: root }));
      await saved(alice("PUT", "/api/workshop/autosave", { project_root: root, key: "kept.pipeline.yaml", draft, messages: [], autoApply: false }));
      const { thread } = await saved(alice("POST", "/api/guide/threads", {}));
      const session = await saved(alice("POST", "/api/agent-author/sessions", { draft: { name: "Scout" } }));
      await saved(alice("POST", "/api/settings", { workshopModel: "alice/model" }));
      await first.close();
      // No drafts or chats were written to the disk.
      const written = await readdir(home, { recursive: true });
      expect(written.filter((file) => /^(workshop[/\\](sessions|builds|autosave)|guide|owners|agents[/\\]author-sessions)[/\\]/.test(file))).toEqual([]);
      await replaceDisk(root);

      const again = caller(await start(), ALICE);
      expect((await again("GET", "/api/workshop/sessions")).body.sessions.map((row: { id: string }) => row.id)).toEqual(["chat"]);
      expect((await again("GET", "/api/workshop/builds")).body.builds.map((row: { id: string }) => row.id)).toEqual(["built"]);
      expect((await again("GET", `/api/workshop/autosave${at(root)}&key=kept.pipeline.yaml`)).body.autosave.draft).toEqual(draft);
      expect((await again("GET", "/api/guide/threads")).body.threads.map((row: { id: string }) => row.id)).toEqual([thread.id]);
      expect((await again("GET", `/api/agent-author/sessions/${session.id}`)).status).toBe(200);
      expect((await again("GET", "/api/settings")).body.workshopModel).toBe("alice/model");
    });
  });
});

describe("a Host with a config store, started again on an empty disk", () => {
  it("has each owner's connection, A2A caller, MCP server, email account and their secrets, and writes none of them to disk", async () => {
    const env = { STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", STAGEFLOW_IDENTITY_ALLOW_LOOPBACK: "1", STAGEFLOW_WORKSPACE_ID: "w" };
    await withEnv(env, async () => {
      registerChannelProvider(createTelegramProvider({ fetch: fakeTelegram }));
      const config = new MemoryHostConfigStore();
      const secrets = new MemorySecretSource();
      const identity = { store: new MemoryIdentityStore(), settings: new MemoryIdentitySettingsStore() };
      const { start } = await durable({ stores: { config, identity, mcpGrants: new MemoryMcpGrantStore() }, secrets });
      const remote = await fakeMcpServer({ auth: "oauth", accessToken: "alice-remote-access-token" });
      onCleanup(remote.close);
      const orders = await startOrderApiFixture({ credential: "alice-order-credential" });
      onCleanup(() => orders.close());
      // The same path across restarts, as a redeployed container has: email accounts are kept per project path.
      const hostRoot = await project("sf-disk-config-host-");
      const first = await start(hostRoot);
      const root = await emptyProject(first, ALICE);
      const alice = caller(first, ALICE);
      await saved(alice("POST", "/api/connections", { provider: "telegram", id: "tg", secrets: { botToken: "1:alice-bot-token-value", inboundSecret: "alice-inbound-value" } }));
      await saved(alice("POST", "/api/a2a/enable", { public_url: new URL(first.url).origin }));
      const { token } = await saved(alice("POST", "/api/a2a/callers", { id: "acme" }));
      await saved(alice("PUT", "/api/project-mcp/crm", { config: { url: "https://crm.example/mcp", headers: { Authorization: "Bearer ${CRM_TOKEN}" } } }));
      await saved(alice("PUT", "/api/mcp-secrets/CRM_TOKEN", { value: "alice-crm-token-value" }));
      await saved(alice("PUT", "/api/project-mcp/remote", { config: { url: remote.url } }));
      const { authorizationUrl } = await saved(alice("POST", "/api/project-mcp/remote/oauth/start", {}));
      const redirect = new URL(new URL(authorizationUrl).searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "auth-code");
      redirect.searchParams.set("state", new URL(authorizationUrl).searchParams.get("state")!);
      await saved(alice("POST", "/api/project-mcp/remote/oauth/complete", { input: redirect.toString() }));
      await saved(alice("POST", "/api/identity/setup/enable", {}));
      const { orders: configured } = await saved(alice("POST", "/api/identity/setup/orders", { endpoint: orders.url, audience: "orders-api", credential: "alice-order-credential" }));
      const connection = { host: "mail.example.com", port: 993, username: "agent@example.com", auth: { type: "password", secretRef: "env:MAIL_PASSWORD" } };
      const account = await saved(caller(first, HOST_OWNER)("POST", "/api/email/accounts", {
        displayName: "Inbox", address: "agent@example.com", enabled: false, imap: connection, smtp: connection,
      }));
      await first.close();
      const onDisk = async () => {
        const written = await readdir(home, { recursive: true });
        expect(written.filter((file) => /(connections\.yaml|a2a\.yaml|\.mcp\.json|email-accounts\.json|-secrets\.json|mcp-oauth\.key|credentials\.json)$/.test(file))).toEqual([]);
        await expect(readFile(path.join(hostRoot, ".stageflow", "email-accounts.json"), "utf8")).rejects.toThrow();
      };
      await onDisk();
      await replaceDisk(root, hostRoot);

      const second = await start(hostRoot);
      const again = caller(second, ALICE);
      expect((await again("GET", "/api/connections")).body.connections.map((row: { id: string }) => row.id)).toEqual(["tg"]);
      expect((await again("GET", "/api/a2a/callers")).body).toMatchObject({ callers: [{ id: "acme" }] });
      const card = await fetch(`${second.url}${ownerA2aBasePath(ALICE)}/.well-known/agent-card.json`, { headers: { authorization: `Bearer ${token}` } });
      expect(card.status).toBe(200);
      expect((await again("GET", "/api/project-mcp/crm")).body.config.url).toBe("https://crm.example/mcp");
      expect((await caller(second, HOST_OWNER)("GET", "/api/email/accounts")).body.accounts).toEqual([account]);
      expect((await caller(second, BOB)("GET", "/api/connections")).body.connections).toEqual([]);

      expect((await again("GET", "/api/mcp-secrets")).body.secrets).toEqual([{ name: "CRM_TOKEN", usedBy: ["crm"] }]);
      expect((await again("GET", "/api/project-mcp/remote/oauth")).body.status).toBe("authenticated");
      expect(await secrets.get(ALICE, "mcp", "CRM_TOKEN")).toBe("alice-crm-token-value");
      expect((await again("GET", "/api/identity/setup")).body.orders).toMatchObject({ hasCredential: true, signingKey: configured.signingKey });
      expect((await again("POST", "/api/identity/setup/orders/test", { orderId: "order-a" })).body).toMatchObject({ ok: true, signingVerified: true });
      await onDisk();
    });
  });

  it("ignores project-root connections.yaml and a2a.yaml for every owner", async () => {
    await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
      const { start } = await durable({ stores: { config: new MemoryHostConfigStore() }, secrets: new MemorySecretSource() });
      const hostRoot = await project("sf-disk-ignored-");
      await writeFile(path.join(hostRoot, "connections.yaml"), "version: 1\nconnections:\n  - id: stray\n    provider: telegram\n    secrets: { botToken: env:STRAY, inboundSecret: env:STRAY }\n");
      await writeFile(path.join(hostRoot, "a2a.yaml"), "not: [valid");
      const host = await start(hostRoot);
      for (const owner of [HOST_OWNER, LOCAL_OWNER, ALICE]) {
        expect((await caller(host, owner)("GET", "/api/connections")).body.connections).toEqual([]);
      }
      expect((await caller(host, HOST_OWNER)("GET", "/api/a2a/status")).body.state).toBe("disabled");
    });
  });

  it("refuses a second Host on another send or mailbox store while this one runs", async () => {
    for (const stores of [{ sends: new MemorySendLedgerStore() }, { mailboxes: new MemoryMailboxStore() }]) {
      const first = await durable({ stores, blobs: undefined });
      const host = await first.start();
      await expect((await durable({ blobs: undefined })).start()).rejects.toThrow(/send records or mailbox progress/);
      await host.close();
    }
  });

  it("refuses a second Host on another config store while this one runs", async () => {
    const first = await durable({ stores: { config: new MemoryHostConfigStore() }, blobs: undefined });
    const host = await first.start();
    await expect((await durable({ blobs: undefined })).start()).rejects.toThrow(/config store/);
    await (await first.start()).close();
    await host.close();
  });
});

/**
 * A stage that sends once and notes what came of it. With `stays`, it then never finishes, so the Host can be
 * stopped with the run still going and the next one opens the stage again.
 */
function sendingAgent(send: (input: StageRunInput) => Promise<unknown>) {
  const state = { outcomes: [] as Array<{ receipt?: unknown; code?: string }>, stays: true };
  const agent: StagePort = {
    openStage(input): StageHandle {
      const stays = state.stays;
      return {
        stageId: input.stage.id,
        async next() {
          state.outcomes.push(await send(input).then(
            (receipt) => ({ receipt }),
            (error: { code?: string }) => ({ code: error.code }),
          ));
          if (stays) await new Promise(() => undefined);
          return { status: "completed", result: { ok: true, envelope: okEnvelope("sent") } };
        },
        deliverAnswer() {},
        async close() {},
      };
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return { agent, state };
}

/** Saves a one-stage pipeline with `permission` on its stage, and a task, then starts a run of it. */
async function startSending(host: StageflowHost, owner: OwnerScope, root: string, permission: string): Promise<void> {
  const call = caller(host, owner);
  await saved(call("PUT", "/api/catalog/file", {
    project_root: root,
    path: "pipelines/notify.pipeline.yaml",
    create: true,
    content:
      `id: notify\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Send it.\n${permission}` +
      "    io:\n      input:\n        schema:\n          type: object\n      output:\n        schema:\n          type: object\n",
  }));
  await saved(call("POST", "/api/tasks", { project_root: root, directory: "tasks", id: "work", goal: "Send." }));
  const started = await call("POST", "/api/runs", { project_root: root, pipeline: "pipelines/notify.pipeline.yaml", task: "tasks/work.task.yaml" });
  expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
}

type Sending = {
  owner: OwnerScope;
  state: ReturnType<typeof sendingAgent>["state"];
  /** How many times the provider was given the message. */
  delivered: () => number;
  /** A Host on the same stores; its disk is wiped first when one ran before. */
  start: () => Promise<StageflowHost>;
  /** Saves the run that sends and starts it. */
  run: (host: StageflowHost) => Promise<void>;
};

/** A Telegram send as a stage of ALICE's. With `hang`, Telegram takes the message and never answers. */
async function channelSending(hang: boolean): Promise<Sending> {
  let delivered = 0;
  let release = () => {};
  const answered = new Promise<void>((resolve) => { release = resolve; });
  registerChannelProvider(createTelegramProvider({
    fetch: async (input) => {
      if (!String(input).endsWith("/sendMessage")) return Response.json({ ok: true, result: { id: 1, username: "test_bot" } });
      delivered += 1;
      if (hang) await answered;
      return Response.json({ ok: true, result: { message_id: 7 } });
    },
  }));
  const { agent, state } = sendingAgent((input) => input.channels!.send({ text: "done", operationKey: "notice" }));
  const { start } = await durable({
    ...ALL,
    agent,
    blobs: new MemoryBlobStore(),
    secrets: new MemorySecretSource(),
    stores: { config: new MemoryHostConfigStore(), sends: new MemorySendLedgerStore(), mailboxes: new MemoryMailboxStore() },
  });
  const hostRoot = await project("sf-disk-send-host-");
  let root: string | undefined;
  return {
    owner: ALICE,
    state,
    delivered: () => delivered,
    start: async () => {
      if (root !== undefined) {
        await replaceDisk(root, hostRoot);
      }
      const host = await start(hostRoot);
      // Registered after the Host's own cleanup, so it runs first and the Host can close.
      onCleanup(async () => release());
      return host;
    },
    run: async (host) => {
      root = await emptyProject(host, ALICE);
      await saved(caller(host, ALICE)("POST", "/api/connections", { provider: "telegram", id: "tg", secrets: { botToken: "1:alice-bot-token-value", inboundSecret: "alice-inbound-value" } }));
      await startSending(host, ALICE, root, "    channels:\n      - connection: tg\n        to: \"4242\"\n        operations: [send]\n");
    },
  };
}

/** An email send as a stage of the Host owner's. With `hang`, the SMTP server takes the message and never answers. */
async function emailSending(hang: boolean): Promise<Sending & { inbox: Awaited<ReturnType<typeof mailServer>> }> {
  const smtp = await mailServer("smtp", { stallAfterData: hang });
  const inbox = await mailServer("imap");
  onCleanup(async () => { await inbox.close(); });
  let accountId = "";
  const { agent, state } = sendingAgent((input) => input.email!.send({ accountId, operationKey: "notice", to: [{ address: "someone@example.com" }], subject: "Done", text: "done" }));
  const { start } = await durable({
    ...ALL,
    agent,
    blobs: new MemoryBlobStore(),
    secrets: new MemorySecretSource(),
    stores: { config: new MemoryHostConfigStore(), sends: new MemorySendLedgerStore(), mailboxes: new MemoryMailboxStore() },
  });
  const hostRoot = await project("sf-disk-mail-host-");
  await writeFile(path.join(hostRoot, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
  let ran = false;
  return {
    owner: HOST_OWNER,
    state,
    inbox,
    delivered: () => smtp.messages.length,
    start: async () => {
      if (ran) await replaceDisk(hostRoot);
      const host = await start(hostRoot);
      onCleanup(async () => { await smtp.close(); });
      return host;
    },
    run: async (host) => {
      ran = true;
      await register(host, HOST_OWNER, hostRoot);
      const server = (port: number) => ({ host: "127.0.0.1", port, username: "agent", tls: "none", auth: { type: "password", secretRef: "env:MAIL_PASSWORD" } });
      const account = await saved(caller(host, HOST_OWNER)("POST", "/api/email/accounts", {
        displayName: "Inbox", address: "agent@example.com", imap: server(inbox.port), smtp: server(smtp.port),
        allowInsecureLocalDevelopment: true, connectionTimeoutMs: 60000, pollingIntervalMs: 1000,
      }));
      accountId = account.accountId as string;
      await startSending(host, HOST_OWNER, hostRoot, `    email:\n      - accountId: ${accountId}\n        operations: [send]\n`);
    },
  };
}

const sending = <T>(run: () => Promise<T>) =>
  withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", SF_ENGINE: "next", MAIL_PASSWORD: "fixture-secret" }, run);

describe("a send, on a Host started again with an empty disk", () => {
  it.each([
    { kind: "channel", make: channelSending },
    { kind: "email", make: emailSending },
  ])("does not send a $kind message again after a settled send", ({ make }) => sending(async () => {
    const send = await make(false);
    const first = await send.start();
    await send.run(first);
    await poll(async () => send.state.outcomes.length === 1, "the first Host sends");
    expect(send.state.outcomes[0]!.receipt).toBeDefined();
    await first.close();

    send.state.stays = false;
    await send.start();
    await poll(async () => send.state.outcomes.length === 2, "the resumed stage sends");
    expect(send.state.outcomes[1]).toEqual(send.state.outcomes[0]);
    expect(send.delivered()).toBe(1);
  }));

  it.each([
    { kind: "channel", make: channelSending, unknown: "CHANNEL_SEND_OUTCOME_UNKNOWN" },
    { kind: "email", make: emailSending, unknown: "EMAIL_SEND_OUTCOME_UNKNOWN" },
  ])("answers $unknown when the Host was killed between reserving and settling", ({ make, unknown }) => sending(async () => {
    const send = await make(true);
    const first = await send.start();
    await send.run(first);
    await poll(async () => send.delivered() === 1, "the provider has the message");

    // The first Host is left as a killed one leaves its stores: reserved, never settled.
    send.state.stays = false;
    await send.start();
    await poll(async () => send.state.outcomes.length >= 1, "the resumed stage sends");
    expect(send.state.outcomes[0]).toEqual({ code: unknown });
    expect(send.delivered()).toBe(1);
  }));

  it("reads on from where the mailbox was, so no message is received twice or missed", () => sending(async () => {
    const send = await emailSending(false);
    send.state.stays = false;
    const events = async (host: StageflowHost) =>
      (await caller(host, HOST_OWNER)("GET", "/api/email/events")).body.events as Array<{ state: string; event: { message: { subject?: string } } }>;
    const deliver = (uid: number) => send.inbox.mailboxes.get("INBOX")!.messages.push({
      uid, source: Buffer.from(`From: a@example.com\r\nSubject: m${uid}\r\n\r\nhi\r\n`), flags: new Set(), receivedAt: new Date(),
    });
    const watching = async (host: StageflowHost) =>
      ((await caller(host, HOST_OWNER)("GET", "/api/email/watchers")).body.watchers as Array<{ state: string }>).some((w) => w.state === "watching");

    const first = await send.start();
    await send.run(first);
    await poll(() => watching(first), "the mailbox is watched");
    deliver(1);
    await poll(async () => (await events(first)).filter((e) => e.state === "accepted").length === 1, "the first message is received");
    await first.close();
    deliver(2);

    const second = await send.start();
    await poll(async () => (await events(second)).filter((e) => e.state === "accepted").length === 2, "the message that arrived meanwhile is received");
    expect((await events(second)).map((e) => e.event.message.subject)).toEqual(["m1", "m2"]);
  }));
});

describe("trigger, eval and dataset definitions kept in the store", () => {
  const quiet = <T>(run: () => Promise<T>) => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", STAGEFLOW_MCP_STATELESS: "1" }, run);

  it("stores edits made over HTTP and MCP", () => quiet(async () => {
    const { start } = await durable();
    const first = await start();
    const root = await emptyProject(first, ALICE);
    await saveAll(first, ALICE, root);
    const call = caller(first, ALICE);

    await saved(call("PATCH", "/api/triggers/tick", { enabled: false }));
    const updated = await mcpAs(first, ALICE, "save_trigger", {
      mode: "update", id: "tick", project_root: root, pipeline: "hello", task: "work", kind: "schedule",
      schedule: { cron: "0 5 * * *" }, enabled: false,
    });
    expect(updated.isError, JSON.stringify(updated.payload)).toBe(false);

    const dataset = await saved(call("GET", `/api/datasets/smoke${at(root)}`));
    const patched = await saved(call("PATCH", "/api/datasets/smoke/cases", {
      project_root: root, base_hash: dataset.hash, ops: [{ op: "add", case: { id: "two", input: { text: "hi" } } }],
    }));
    // An error thrown by a write inside the root's lock keeps its code.
    const stale = await call("PATCH", "/api/datasets/smoke/cases", { project_root: root, base_hash: dataset.hash, ops: [{ op: "delete", id: "one" }] });
    expect([stale.status, stale.body.code]).toEqual([409, "FILE_CHANGED"]);
    const appended = await mcpAs(first, ALICE, "save_dataset", {
      mode: "update", action: "append", dataset_id: "smoke", project_root: root, base_hash: patched.hash,
      cases: [{ id: "three", input: { text: "hey" } }],
    });
    expect(appended.isError, JSON.stringify(appended.payload)).toBe(false);

    const current = await saved(call("GET", `/api/evals/smoke${at(root)}`));
    await saved(call("PUT", "/api/evals/smoke", {
      project_root: root, base_hash: current.file_hash, definition: { ...evalDefinition(), name: "Renamed" },
    }));

    const files = ["stageflow.yaml", "triggers/tick.trigger.yaml", "datasets/smoke.dataset.jsonl", "evals/smoke.eval.yaml"];
    const read = () => Promise.all(files.map((file) => readFile(path.join(root, file), "utf8")));
    const before = await read();
    expect(before[1]).toContain("0 5 * * *");
    expect(before[2]!.trim().split("\n")).toHaveLength(3);
    expect(before[3]).toContain("Renamed");
    await first.close();
    await replaceDisk(root);
    await start();
    expect(await read()).toEqual(before);
  }));

  it.each([
    { options: { triggerDefinitions: "store" }, kept: "triggers/tick.trigger.yaml" },
    { options: { evalDefinitions: "store" }, kept: "evals/smoke.eval.yaml" },
  ] as const)("keeps the manifest when only $kept is stored", ({ options, kept }) => quiet(async () => {
    const { start } = await durable(options);
    const first = await start();
    const root = await emptyProject(first, ALICE);
    await saveAll(first, ALICE, root);
    const manifest = await readFile(path.join(root, "stageflow.yaml"), "utf8");
    await first.close();
    await replaceDisk(root);
    await start();
    expect(await readFile(path.join(root, "stageflow.yaml"), "utf8")).toBe(manifest);
    await readFile(path.join(root, kept), "utf8");
    await expect(readFile(path.join(root, "pipelines/hello.pipeline.yaml"), "utf8")).rejects.toThrow();
  }));

  it("reads a shared root as files, and another owner's definitions as missing", () => quiet(async () => {
    const { start } = await durable();
    const host = await start();
    const own = await emptyProject(host, ALICE);
    await saveAll(host, ALICE, own);
    expect((await caller(host, BOB)("GET", "/api/triggers")).body.triggers).toEqual([]);
    expect((await caller(host, BOB)("GET", `/api/evals/smoke${at(own)}`)).status).toBe(400);
    expect((await caller(host, BOB)("GET", "/api/evals/smoke")).status).toBe(404);

    const shared = await emptyProject(host, ALICE);
    await saveAll(host, ALICE, shared);
    await register(host, HOST_OWNER, shared);
    const file = path.join(shared, "triggers/tick.trigger.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("id: tick", "id: edited"));
    await rm(path.join(shared, "evals/smoke.eval.yaml"));
    const hosts = await listed(host, HOST_OWNER, shared);
    expect(hosts).toMatchObject({ triggers: ["edited"], evals: [], dataset: 200 });
  }));

  it("keeps files as the truth by default", () => quiet(async () => {
    const { start, catalog } = await durable({});
    const host = await start();
    const root = await emptyProject(host, ALICE);
    await saveAll(host, ALICE, root);
    await rm(path.join(root, "triggers/tick.trigger.yaml"));
    await rm(path.join(root, "evals/smoke.eval.yaml"));
    expect(await listed(host, ALICE, root)).toMatchObject({ triggers: [], evals: [] });
    expect((catalog as unknown as { files: Map<string, string> }).files.size).toBe(0);
  }));
});
