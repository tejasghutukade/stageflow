import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { AGENT_SCHEDULE_ROOTS_TIMER_ID, agentScheduleReconcileTimerId } from "../src/agents/scheduleSource.js";
import { agentProjectKey } from "../src/agents/store.js";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRevisionStore } from "../src/catalog/memoryRevisionStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type CreateHostOptions, type HostStores, type OwnerResolver, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { TimerRecord } from "../src/timers/timerStore.js";
import { withEnv } from "./helpers/withEnv.js";

const PROVIDER = "faux-embedded";
const MODEL = "agent-model";
const OWNER_HEADER = "x-test-owner";
const VISITOR = "visitor_aaaaaaaaaaaa";
const HOST_OWNER = ownerScope("host");
const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A writable project with an `agents/` folder, by its real path (registered roots are stored resolved). */
async function project(prefix: string): Promise<string> {
  const root = await realpath(await scratch(prefix));
  await mkdir(path.join(root, "agents"));
  return root;
}

/** Model access an embedding Host might give, served by a scripted fake: every call answers "hello back". */
function stubModelAccess(): ModelAccess {
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
  faux.setResponses(Array.from({ length: 40 }, () => fauxAssistantMessage("hello back")));
  return {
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
}

/** Records every timer set and brings each agent schedule forward to now once, so a daily cron fires in the test. */
class DueNowTimerStore extends MemoryTimerStore {
  readonly sets: TimerRecord[] = [];
  private readonly broughtForward = new Set<string>();
  override async set(timer: TimerRecord): Promise<void> {
    this.sets.push(timer);
    const key = `${timer.owner.id}\0${timer.timerId}`;
    if (timer.kind === "agent.schedule" && !this.broughtForward.has(key)) {
      this.broughtForward.add(key);
      return super.set({ ...timer, dueAt: new Date().toISOString() });
    }
    return super.set(timer);
  }
}

function memoryStores(workspaceRoot: string, agents: MemoryAgentStore, timers: MemoryTimerStore): HostStores {
  const revisions = new MemoryRevisionStore(async (owner, projectKey, agentId, revision) =>
    (await agents.getRevision(owner, projectKey, agentId, revision)) !== undefined,
  );
  const run = new MemoryRunStore({ workspaceRoot, revisions });
  return {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions: run.revisions,
    timers,
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
    agents,
  };
}

/** A strict resolver: Host work is the "host" owner, a request names its owner or is refused. */
const resolveOwner: OwnerResolver = ({ surface, request }) => {
  if (surface === "system") return HOST_OWNER;
  const id = request?.headers[OWNER_HEADER];
  return typeof id === "string" ? ownerScope(id) : undefined;
};

async function startHost(
  rootDir: string,
  agents: MemoryAgentStore,
  timers: MemoryTimerStore,
  options: Partial<CreateHostOptions> = {},
): Promise<StageflowHost> {
  const host = await createHost({
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
    agent: scriptedFakeAgent([]),
    blobs: new MemoryBlobStore(),
    stores: memoryStores(await scratch("sf-agent-roots-ws-"), agents, timers),
    modelAccess: stubModelAccess(),
    ...options,
  });
  cleanups.push(() => host.close());
  return host;
}

function caller(host: StageflowHost, owner?: OwnerScope) {
  return async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${host.url}${route}`, {
      method,
      headers: { "content-type": "application/json", ...(owner !== undefined ? { [OWNER_HEADER]: owner.id } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : {}) as Record<string, any> };
  };
}

/** A visitor of the public chat: no owner header, no token. The slug is the credential. */
function visitor(host: StageflowHost) {
  return async (slug: string, suffix: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await fetch(`${host.url}/api/public/chat/${slug}${suffix}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", "x-visitor-id": VISITOR },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: response.status, text: await response.text() };
  };
}

/** Registers `root` for `owner` and creates an enabled agent there; returns its web chat slug. */
async function ownerAgent(
  host: StageflowHost,
  owner: OwnerScope | undefined,
  root: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const call = caller(host, owner);
  expect((await call("POST", "/api/projects", { project_root: root })).status).toBe(200);
  const query = `?project_root=${encodeURIComponent(root)}`;
  const created = await call("POST", `/api/agents${query}`, {
    definition: {
      id: "helper",
      name: `Helper of ${owner?.id ?? "local"}`,
      instructions: "Answer briefly.",
      model: { id: `${PROVIDER}/${MODEL}` },
      ...overrides,
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await call("POST", `/api/agents/helper/enable${query}`)).status).toBe(200);
  return created.body.definition.web_chat.slug as string;
}

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const isAgentReconcile = (timer: TimerRecord): boolean =>
  timer.kind === "trigger.reconcile" && (timer.payload as { source?: string } | null)?.source === "agent_schedule";

const schedule = { schedule: { cron: "0 9 * * *", timezone: "UTC", message: "Post the digest" } };

describe("an embedded Host serving several owners, each with its own agent root", () => {
  it("fires each owner's scheduled agent in that owner's scope and root", async () => {
    await withEnv({ STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS: "50" }, async () => {
      const agents = new MemoryAgentStore();
      const timers = new DueNowTimerStore();
      const host = await startHost(await project("sf-agent-roots-host-"), agents, timers, { resolveOwner });
      // Both roots are registered after the Host started: the reconcile tick picks them up.
      const rootA = await project("sf-agent-roots-a-");
      const rootB = await project("sf-agent-roots-b-");
      await ownerAgent(host, ALICE, rootA, schedule);
      await ownerAgent(host, BOB, rootB, schedule);

      const scheduled = async (owner: OwnerScope, root: string) =>
        (await agents.listSessions(owner, agentProjectKey(root), "helper", { limit: 10, source: "schedule" })).sessions;
      for (const [owner, root] of [[ALICE, rootA], [BOB, rootB]] as const) {
        await poll(async () => (await scheduled(owner, root)).length > 0, `${owner.id}'s scheduled session opens`);
        const [session] = await scheduled(owner, root);
        await poll(
          async () => (await agents.listMessages(owner, session!.id)).some((message) => message.text === "hello back"),
          `${owner.id}'s scheduled turn replies`,
        );
        expect((await agents.listMessages(owner, session!.id))[0]?.text).toBe("Post the digest");
      }
      // Nothing crossed: no owner got the other's root, and the Host owner got neither.
      expect(await scheduled(ALICE, rootB)).toEqual([]);
      expect(await scheduled(BOB, rootA)).toEqual([]);
      expect(await scheduled(HOST_OWNER, rootA)).toEqual([]);
      expect(await scheduled(HOST_OWNER, rootB)).toEqual([]);

      const reconciles = timers.sets.filter(isAgentReconcile);
      expect(reconciles.some((timer) => timer.owner.id === "alice" && timer.timerId === agentScheduleReconcileTimerId(rootA))).toBe(true);
      expect(reconciles.some((timer) => timer.owner.id === "bob" && timer.timerId === agentScheduleReconcileTimerId(rootB))).toBe(true);
      const fires = timers.sets.filter((timer) => timer.kind === "agent.schedule");
      expect(fires.filter((timer) => timer.owner.id === "alice").every((timer) => (timer.payload as { projectRoot: string }).projectRoot === rootA)).toBe(true);
      expect(fires.filter((timer) => timer.owner.id === "bob").every((timer) => (timer.payload as { projectRoot: string }).projectRoot === rootB)).toBe(true);
    });
  });

  it("serves each owner's web chat slug from its own agent and stores the session under that owner", async () => {
    const agents = new MemoryAgentStore();
    const host = await startHost(await project("sf-agent-roots-host-"), agents, new MemoryTimerStore(), { resolveOwner });
    const rootA = await project("sf-agent-roots-a-");
    const rootB = await project("sf-agent-roots-b-");
    // Both owners name their agent "helper": only the slug tells them apart.
    const slugA = await ownerAgent(host, ALICE, rootA);
    const slugB = await ownerAgent(host, BOB, rootB);
    const pub = visitor(host);

    const threads: Record<string, string> = {};
    for (const [owner, root, slug] of [[ALICE, rootA, slugA], [BOB, rootB, slugB]] as const) {
      const info = await pub(slug, "");
      expect(info.status, info.text).toBe(200);
      expect(JSON.parse(info.text)).toMatchObject({ agent: { name: `Helper of ${owner.id}` } });
      const made = await pub(slug, "/threads", { method: "POST" });
      expect(made.status, made.text).toBe(201);
      const threadId = JSON.parse(made.text).thread.id as string;
      threads[owner.id] = threadId;
      const sent = await pub(slug, `/threads/${threadId}/messages`, { method: "POST", body: { text: "hi" } });
      expect(sent.status).toBe(200);
      const frames = sent.text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
      expect(frames.at(-1), sent.text).toMatchObject({ type: "done", message: { role: "assistant", text: "hello back" } });

      const stored = await agents.getSession(owner, threadId);
      expect(stored).toMatchObject({ agentId: "helper", projectKey: agentProjectKey(root), source: "web_public", sourceRef: VISITOR });
      expect((await agents.listMessages(owner, threadId)).map((message) => message.text)).toEqual(["hi", "hello back"]);
      const history = await pub(slug, `/threads/${threadId}`);
      expect(history.status).toBe(200);
      expect(JSON.parse(history.text).messages.map((m: { text: string }) => m.text)).toEqual(["hi", "hello back"]);
    }

    // A slug of one owner never reaches the other owner's agents or sessions.
    expect(await agents.getSession(BOB, threads.alice!)).toBeUndefined();
    expect(await agents.getSession(ALICE, threads.bob!)).toBeUndefined();
    expect(await agents.getSession(HOST_OWNER, threads.alice!)).toBeUndefined();
    expect((await pub(slugA, `/threads/${threads.bob}`)).status).toBe(404);
    expect((await pub(slugB, `/threads/${threads.alice}`)).status).toBe(404);
    expect((await pub(slugA, `/threads/${threads.bob}/messages`, { method: "POST", body: { text: "hi" } })).status).toBe(404);
    expect(JSON.parse((await pub(slugA, "/threads")).text).threads.map((t: { id: string }) => t.id)).toEqual([threads.alice]);
    expect(JSON.parse((await pub(slugB, "/threads")).text).threads.map((t: { id: string }) => t.id)).toEqual([threads.bob]);
  });

  it("refuses a slug that two owners' agents both claim rather than pick one", async () => {
    const agents = new MemoryAgentStore();
    const host = await startHost(await project("sf-agent-roots-host-"), agents, new MemoryTimerStore(), { resolveOwner });
    const slugA = await ownerAgent(host, ALICE, await project("sf-agent-roots-a-"));
    const pub = visitor(host);
    expect((await pub(slugA, "")).status).toBe(200);

    const rootB = await project("sf-agent-roots-b-");
    await ownerAgent(host, BOB, rootB, { web_chat: { enabled: true, slug: slugA } });
    const claimed = await pub(slugA, "/threads", { method: "POST" });
    expect(claimed.status).toBe(404);
    expect(JSON.parse(claimed.text)).toMatchObject({ code: "web_chat.unavailable" });
    expect((await agents.listSessions(BOB, agentProjectKey(rootB), "helper", { limit: 10 })).sessions).toEqual([]);
  });

  it("takes the agent roots from createHost({ agentRoots }) when given", async () => {
    await withEnv({ STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS: "50" }, async () => {
      const agents = new MemoryAgentStore();
      const timers = new DueNowTimerStore();
      const rootA = await project("sf-agent-roots-a-");
      const rootB = await project("sf-agent-roots-b-");
      const host = await startHost(await project("sf-agent-roots-host-"), agents, timers, {
        resolveOwner,
        // Only alice's root is served; bob registered his, but the embedding Host does not list it.
        agentRoots: async () => [{ owner: ALICE, projectRoot: rootA }],
      });
      const slugA = await ownerAgent(host, ALICE, rootA, schedule);
      const slugB = await ownerAgent(host, BOB, rootB, schedule);
      await poll(
        async () => (await agents.listSessions(ALICE, agentProjectKey(rootA), "helper", { limit: 10, source: "schedule" })).sessions.length > 0,
        "alice's scheduled session opens",
      );
      const pub = visitor(host);
      expect((await pub(slugA, "")).status).toBe(200);
      expect((await pub(slugB, "")).status).toBe(404);
      expect(timers.sets.some((timer) => timer.owner.id === "bob")).toBe(false);
    });
  });

  it("keeps a plain local Host on its one default root and owner", async () => {
    await withEnv({ STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS: "50" }, async () => {
      const agents = new MemoryAgentStore();
      const timers = new DueNowTimerStore();
      const root = await project("sf-agent-roots-local-");
      const host = await startHost(root, agents, timers);
      const call = caller(host);
      const created = await call("POST", "/api/agents", {
        definition: { id: "helper", name: "Helper", instructions: "Answer briefly.", model: { id: `${PROVIDER}/${MODEL}` }, ...schedule },
      });
      expect(created.status).toBe(201);
      await call("POST", "/api/agents/helper/enable");
      const slug = created.body.definition.web_chat.slug as string;

      await poll(
        async () => (await agents.listSessions(LOCAL_OWNER, agentProjectKey(root), "helper", { limit: 10, source: "schedule" })).sessions.length > 0,
        "the local scheduled session opens",
      );
      const pub = visitor(host);
      const made = await pub(slug, "/threads", { method: "POST" });
      expect(made.status, made.text).toBe(201);
      expect(await agents.getSession(LOCAL_OWNER, JSON.parse(made.text).thread.id)).toMatchObject({ projectKey: agentProjectKey(root) });

      const reconcileIds = new Set(timers.sets.filter(isAgentReconcile).map((timer) => `${timer.owner.id} ${timer.timerId}`));
      expect([...reconcileIds].sort()).toEqual([`local ${AGENT_SCHEDULE_ROOTS_TIMER_ID}`, `local ${agentScheduleReconcileTimerId(root)}`].sort());
    });
  });
});
