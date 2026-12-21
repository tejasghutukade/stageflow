import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { AGENT_SCHEDULE_ROOTS_TIMER_ID, agentScheduleReconcileTimerId } from "../src/agents/scheduleSource.js";
import { agentProjectKey } from "../src/agents/store.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { TimerRecord } from "../src/timers/timerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  MODEL,
  PROVIDER,
  VISITOR,
  caller,
  ownerAgent,
  poll,
  project,
  resolveOwner,
  runCleanups,
  startHost,
  visitor,
} from "./helpers/multiOwnerHost.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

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

  it("keeps a slug with the owner that claimed it first and refuses it to the other", async () => {
    const agents = new MemoryAgentStore();
    const host = await startHost(await project("sf-agent-roots-host-"), agents, new MemoryTimerStore(), { resolveOwner });
    const slugA = await ownerAgent(host, ALICE, await project("sf-agent-roots-a-"));
    const pub = visitor(host);
    expect((await pub(slugA, "")).status).toBe(200);

    const rootB = await project("sf-agent-roots-b-");
    const asBob = caller(host, BOB);
    expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
    const refused = await asBob("POST", `/api/agents?project_root=${encodeURIComponent(rootB)}`, {
      definition: { id: "helper", name: "Copy", instructions: "Hi.", model: { id: `${PROVIDER}/${MODEL}` }, web_chat: { enabled: true, slug: slugA } },
    });
    expect(refused.status).toBe(422);
    expect(refused.body.issues).toEqual([expect.objectContaining({ path: "web_chat.slug", code: "web_chat.slug_taken" })]);
    const made = await pub(slugA, "/threads", { method: "POST" });
    expect(made.status, made.text).toBe(201);
    expect(await agents.getSession(ALICE, JSON.parse(made.text).thread.id)).toBeDefined();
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
      // No agent schedule timer for Bob's root (his pipeline trigger sources have timers of their own).
      const agentScheduleTimer = (timer: { timerId: string; payload: unknown }) =>
        timer.timerId.startsWith("agent.schedule:") || (timer.payload as { source?: string } | null)?.source === "agent_schedule";
      expect(timers.sets.some((timer) => timer.owner.id === "bob" && agentScheduleTimer(timer))).toBe(false);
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
