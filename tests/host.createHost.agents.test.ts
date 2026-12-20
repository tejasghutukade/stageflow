import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { agentProjectKey } from "../src/agents/store.js";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type HostStores, type OwnerResolver, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { sfOwnedAuthPath } from "../src/runtime/credentialBinding.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { TimerRecord } from "../src/timers/timerStore.js";
import { withEnv } from "./helpers/withEnv.js";

const PROVIDER = "faux-embedded";
const MODEL = "agent-model";
const OWNER_HEADER = "x-test-owner";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Model access whose only provider is a scripted fake: every reply is "hello back". */
function fakeModelAccess(): { modelAccess: ModelAccess; calls: () => number } {
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
  faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("hello back")));
  const modelAccess: ModelAccess = {
    async openModelRuntime() {
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerProvider(PROVIDER, {
        api: faux.api,
        streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
        baseUrl: "http://localhost:0",
        apiKey: "test",
        models: [
          {
            id: MODEL,
            name: MODEL,
            contextWindow: 100_000,
            maxTokens: 1000,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      });
      return runtime;
    },
  };
  return { modelAccess, calls: () => faux.state.callCount };
}

/** A timer store that records every timer set and brings the first agent schedule forward to now. */
class DueNowTimerStore extends MemoryTimerStore {
  readonly sets: TimerRecord[] = [];
  private broughtForward = false;
  override async set(timer: TimerRecord): Promise<void> {
    this.sets.push(timer);
    if (timer.kind === "agent.schedule" && !this.broughtForward) {
      this.broughtForward = true;
      return super.set({ ...timer, dueAt: new Date().toISOString() });
    }
    return super.set(timer);
  }
}

function memoryStores(workspaceRoot: string, agents?: MemoryAgentStore): HostStores {
  const run = new MemoryRunStore({ workspaceRoot });
  return {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions: run.revisions,
    timers: new MemoryTimerStore(),
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
    ...(agents !== undefined ? { agents } : {}),
  };
}

// The Pi agent runtime wants a usable auth.json for a provider it does not know; the test home is per file.
beforeAll(async () => {
  await mkdir(path.dirname(sfOwnedAuthPath()), { recursive: true });
  await writeFile(sfOwnedAuthPath(), JSON.stringify({ faux: { type: "api_key", key: "x" } }));
});

/** A writable project with an `agents/` folder. */
async function project(): Promise<string> {
  const root = await scratch("sf-host-agents-");
  await mkdir(path.join(root, "agents"));
  return root;
}

async function startHost(rootDir: string, options: Parameters<typeof createHost>[0]): Promise<StageflowHost> {
  const host = await createHost({
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
    agent: scriptedFakeAgent([]),
    blobs: new MemoryBlobStore(),
    ...options,
  });
  cleanups.push(() => host.close());
  return host;
}

function caller(host: StageflowHost, owner?: OwnerScope) {
  return async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${host.url}${route}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(owner !== undefined ? { [OWNER_HEADER]: owner.id } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : {}) as Record<string, any> };
  };
}

const definition = (overrides: Record<string, unknown> = {}) => ({
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: { id: `${PROVIDER}/${MODEL}` },
  ...overrides,
});

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function sqliteFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (/\.db(-wal|-shm|-journal)?$/.test(entry.name)) found.push(path.relative(dir, child));
    }
  };
  await walk(dir);
  return found;
}

describe("createHost({ stores: { agents } })", () => {
  it("serves agents, enables one and chats with it, keeping the session in the injected store", async () => {
    const root = await project();
    {
      const agents = new MemoryAgentStore();
      const model = fakeModelAccess();
      const host = await startHost(root, {
        stores: memoryStores(await scratch("sf-host-agents-ws-"), agents),
        modelAccess: model.modelAccess,
      });
      const call = caller(host);

      expect(await call("GET", "/api/agents")).toEqual({ status: 200, body: { agents: [] } });
      const created = await call("POST", "/api/agents", { definition: definition() });
      expect(created.status).toBe(201);
      expect(created.body.agent).toMatchObject({ id: "helper", revision: 1, enabled: false });
      const enabled = await call("POST", "/api/agents/helper/enable");
      expect(enabled.body.agent).toMatchObject({ enabled: true });

      const chat = await call("POST", "/api/agents/helper/chat", { message: "hi" });
      expect(chat.status, JSON.stringify(chat.body)).toBe(200);
      const sessionId = chat.body.session.id as string;
      expect(chat.body.messages.map((message: { text: string }) => message.text)).toEqual(["hi", "hello back"]);
      expect(model.calls()).toBe(1);

      const stored = await agents.getSession(LOCAL_OWNER, sessionId);
      expect(stored).toMatchObject({ agentId: "helper", projectKey: agentProjectKey(root) });
      expect((await agents.listMessages(LOCAL_OWNER, sessionId)).map((message) => message.text)).toEqual(["hi", "hello back"]);
      expect((await agents.getDefinition(LOCAL_OWNER, agentProjectKey(root), "helper"))?.currentRevision).toBe(enabled.body.agent.revision);

      const listed = await call("GET", "/api/agents/helper/sessions?limit=10");
      expect(listed.body.sessions).toEqual([expect.objectContaining({ id: sessionId })]);
      expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
      expect(await sqliteFiles(root)).toEqual([]);
    }
  });

  it("fires an agent schedule through the injected TimerStore", async () => {
    const root = await project();
    await withEnv(
      { STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS: "50" },
      async () => {
        const agents = new MemoryAgentStore();
        const timers = new DueNowTimerStore();
        const host = await startHost(root, {
          stores: { ...memoryStores(await scratch("sf-host-agents-ws-"), agents), timers },
          modelAccess: fakeModelAccess().modelAccess,
        });
        const call = caller(host);
        await call("POST", "/api/agents", {
          definition: definition({ schedule: { cron: "0 9 * * *", timezone: "UTC", message: "Post the digest" } }),
        });
        await call("POST", "/api/agents/helper/enable");

        const scheduled = async () =>
          (await agents.listSessions(LOCAL_OWNER, agentProjectKey(root), "helper", { limit: 10, source: "schedule" })).sessions;
        await poll(async () => (await scheduled()).length > 0, "scheduled session opens");
        const [session] = await scheduled();
        await poll(
          async () => (await agents.listMessages(LOCAL_OWNER, session!.id)).some((message) => message.text === "hello back"),
          "scheduled turn replies",
        );
        expect((await agents.listMessages(LOCAL_OWNER, session!.id))[0]?.text).toBe("Post the digest");
        expect(timers.sets.some((timer) => timer.kind === "trigger.reconcile" && (timer.payload as { source?: string }).source === "agent_schedule")).toBe(true);
        expect(timers.sets.some((timer) => timer.kind === "agent.schedule")).toBe(true);
      },
    );
  });

  it("keeps each owner's agents apart with resolveOwner", async () => {
    const root = await project();
    {
      const alice = ownerScope("alice");
      const bob = ownerScope("bob");
      const resolveOwner: OwnerResolver = ({ surface, request }) => {
        if (surface === "system") return ownerScope("host");
        const id = request?.headers[OWNER_HEADER];
        return typeof id === "string" ? ownerScope(id) : undefined;
      };
      const agents = new MemoryAgentStore();
      const host = await startHost(root, {
        stores: memoryStores(await scratch("sf-host-agents-ws-"), agents),
        modelAccess: fakeModelAccess().modelAccess,
        resolveOwner,
      });
      expect((await caller(host, alice)("POST", "/api/agents", { definition: definition() })).status).toBe(201);
      await caller(host, alice)("POST", "/api/agents/helper/enable");
      const chat = await caller(host, alice)("POST", "/api/agents/helper/chat", { message: "hi" });
      expect(chat.status, JSON.stringify(chat.body)).toBe(200);
      const sessionId = chat.body.session.id as string;

      expect(await agents.getSession(alice, sessionId)).toBeDefined();
      expect(await agents.getSession(bob, sessionId)).toBeUndefined();
      expect((await caller(host, bob)("GET", `/api/agents/helper/sessions/${sessionId}`)).status).toBe(404);
      expect((await caller(host, bob)("GET", "/api/agents/sessions?limit=10")).body.sessions).toEqual([]);
    }
  });

  it("answers 503 agent.store_unavailable on injected stores with no agent store", async () => {
    const root = await project();
    const host = await startHost(root, { stores: memoryStores(await scratch("sf-host-agents-ws-")) });
    const call = caller(host);
    expect(await call("GET", "/api/agents")).toEqual({ status: 503, body: { code: "agent.store_unavailable" } });
    expect((await call("POST", "/api/agent-inbound/conn-1", {})).body).toEqual({ code: "agent.store_unavailable" });
  });
});
