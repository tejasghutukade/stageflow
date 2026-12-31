import { createHmac } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import { ownerA2aBasePath } from "../src/a2a/ownerEndpoints.js";
import { channelProviders, registerChannelProvider } from "../src/channels/providers.js";
import { createTelegramProvider } from "../src/channels/providers/telegram.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { type CreateHostOptions, type StageflowHost } from "../src/host/index.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  caller,
  mcpAs,
  memoryStores,
  OWNER_HEADER,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";
import { withEnv } from "./helpers/withEnv.js";

/** Telegram's API, answered here: no call leaves the machine. */
const realTelegram = channelProviders().find((provider) => provider.id === "telegram")!;
const fakeTelegram: typeof fetch = async () => Response.json({ ok: true, result: { id: 1, username: "test_bot" } });

afterEach(async () => {
  await runCleanups();
  registerChannelProvider(realTelegram);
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
  if (options.stores?.config) Object.assign(stores, { config: options.stores.config });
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
    content:
      "id: hello\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Say hello.\n" +
      "    io:\n      input:\n        schema:\n          type: object\n      output:\n        schema:\n          type: object\n",
  }));
  await saved(call("POST", "/api/tasks", { project_root: root, directory: "tasks", id: "work", goal: "Do the work." }));
  await saved(call("POST", "/api/triggers", {
    project_root: root, id: "tick", pipeline: "hello", task: "work", kind: "schedule", schedule: EVERY_SECOND,
  }));
  await saved(call("POST", "/api/datasets", { project_root: root, name: "smoke", cases: CASES }));
  await saved(call("POST", "/api/evals", { project_root: root, definition: evalDefinition() }));
}

async function replaceDisk(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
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

describe("a Host with a config store, started again on an empty disk", () => {
  it("has each owner's connection, A2A caller, MCP server and email account, and writes none of them to disk", async () => {
    await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
      registerChannelProvider(createTelegramProvider({ fetch: fakeTelegram }));
      const config = new MemoryHostConfigStore();
      const { start } = await durable({ stores: { config }, secrets: new MemorySecretSource() });
      // The same path across restarts, as a redeployed container has: email accounts are kept per project path.
      const hostRoot = await project("sf-disk-config-host-");
      const first = await start(hostRoot);
      const root = await emptyProject(first, ALICE);
      const alice = caller(first, ALICE);
      await saved(alice("POST", "/api/connections", { provider: "telegram", id: "tg", secrets: { botToken: "1:alice-bot-token-value", inboundSecret: "alice-inbound-value" } }));
      await saved(alice("POST", "/api/a2a/enable", { public_url: new URL(first.url).origin }));
      const { token } = await saved(alice("POST", "/api/a2a/callers", { id: "acme" }));
      await saved(alice("PUT", "/api/project-mcp/crm", { config: { url: "https://crm.example/mcp" } }));
      const connection = { host: "mail.example.com", port: 993, username: "agent@example.com", auth: { type: "password", secretRef: "env:MAIL_PASSWORD" } };
      const account = await saved(caller(first, HOST_OWNER)("POST", "/api/email/accounts", {
        displayName: "Inbox", address: "agent@example.com", enabled: false, imap: connection, smtp: connection,
      }));
      await first.close();
      await replaceDisk(root);
      await replaceDisk(hostRoot);

      const second = await start(hostRoot);
      const again = caller(second, ALICE);
      expect((await again("GET", "/api/connections")).body.connections.map((row: { id: string }) => row.id)).toEqual(["tg"]);
      expect((await again("GET", "/api/a2a/callers")).body).toMatchObject({ callers: [{ id: "acme" }] });
      const card = await fetch(`${second.url}${ownerA2aBasePath(ALICE)}/.well-known/agent-card.json`, { headers: { authorization: `Bearer ${token}` } });
      expect(card.status).toBe(200);
      expect((await again("GET", "/api/project-mcp/crm")).body.config.url).toBe("https://crm.example/mcp");
      expect((await caller(second, HOST_OWNER)("GET", "/api/email/accounts")).body.accounts).toEqual([account]);
      expect((await caller(second, BOB)("GET", "/api/connections")).body.connections).toEqual([]);

      const written = await readdir(globalStageflowHome(), { recursive: true }).catch(() => [] as string[]);
      expect(written.filter((file) => /(connections\.yaml|a2a\.yaml|\.mcp\.json|email-accounts\.json)$/.test(file))).toEqual([]);
      await expect(readFile(path.join(hostRoot, ".stageflow", "email-accounts.json"), "utf8")).rejects.toThrow();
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

  it("refuses a second Host on another config store while this one runs", async () => {
    const first = await durable({ stores: { config: new MemoryHostConfigStore() }, blobs: undefined });
    const host = await first.start();
    await expect((await durable({ blobs: undefined })).start()).rejects.toThrow(/config store/);
    await (await first.start()).close();
    await host.close();
  });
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
