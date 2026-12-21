import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentScheduleSet, AgentScheduleSource, agentScheduleReconcileTimerId } from "../src/agents/scheduleSource.js";
import type { AgentRoot } from "../src/agents/projectRoot.js";
import { runWithOwner } from "../src/owner/context.js";
import { triggerStoreId } from "../src/config/triggerCatalog.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunStore } from "../src/runstore/port.js";
import { GithubPollSource, type GithubPollClient } from "../src/runtime/githubPollSource.js";
import { ScheduleSource } from "../src/runtime/scheduleSource.js";
import type { TriggerFireEvent } from "../src/runtime/triggerPort.js";
import { createLocalTimerDriver } from "../src/timers/localTimerDriver.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { TIMER_KINDS, type TimerKind } from "../src/timers/timerStore.js";
import { agentInput, agentsFixture, type AgentsFixture } from "./helpers/agentsHarness.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { runDueTimers } from "./helpers/timerTestHarness.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const stageFixture = path.join(fixtures, "stages", "clarify.yaml");
const everyMinute = path.join(fixtures, "triggers", "schedule-every-minute.trigger.yaml");
const githubFixture = path.join(fixtures, "triggers", "github-catalog.trigger.yaml");

const T0 = "2026-01-01T00:00:00.000Z";
const RECONCILE_MS = 30_000;

async function seedCatalog(root: string, triggers: Array<{ name: string; body: string }>): Promise<void> {
  for (const dir of ["pipelines", "stages", "tasks", "triggers"]) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n",
  );
  await writeFile(
    path.join(root, "pipelines", "hello.pipeline.yaml"),
    "id: hello\nstages:\n  - id: clarify\n    uses: ../stages/clarify.yaml\n",
  );
  await writeFile(path.join(root, "stages", "clarify.yaml"), await readFile(stageFixture, "utf8"));
  await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
  for (const { name, body } of triggers) await writeFile(path.join(root, "triggers", name), body);
}

async function fixtureBody(file: string): Promise<string> {
  return readFile(file, "utf8");
}

async function setup(triggers: Array<{ name: string; body: string }>) {
  const { root, cleanup } = await initTempGitRepo();
  await seedCatalog(root, triggers);
  clearFindProjectRootCacheForTests();
  const home = await mkdtemp(path.join(tmpdir(), "sf-timers-home-"));
  bindStageflowHomeForTests(home);
  const store = createRunStore({ rootDir: home });
  const wireRoot = await store.ensureProject(LOCAL_OWNER, root);
  return {
    root,
    store,
    wireRoot,
    cleanup: async () => {
      clearFindProjectRootCacheForTests();
      await cleanup();
      await rm(home, { recursive: true, force: true });
    },
  };
}

function clock(initial: string) {
  let current = new Date(initial);
  return {
    now: () => current,
    set: (iso: string) => {
      current = new Date(iso);
    },
    iso: () => current.toISOString(),
  };
}

describe("schedule triggers on durable timers", () => {
  it("makes one timer per enabled schedule trigger, seeds next_run_at without firing, and fires on the timer", async () => {
    const env = await setup([
      { name: "every-minute.trigger.yaml", body: await fixtureBody(everyMinute) },
      { name: "disabled.trigger.yaml", body: (await fixtureBody(everyMinute)).replace("schedule-every-minute", "schedule-off").replace("enabled: true", "enabled: false") },
    ]);
    try {
      const timers = new MemoryTimerStore();
      const time = clock(T0);
      const source = new ScheduleSource({
  owner: LOCAL_OWNER, store: env.store, cwd: env.root, timers, intervalMs: 3_600_000, now: time.now });
      const onFire = vi.fn(async (_e: TriggerFireEvent) => {});
      const handlers = { "trigger.reconcile": () => source.reconcile(), "trigger.schedule": (t: Parameters<typeof source.fire>[0]) => source.fire(t) };
      await source.start(onFire);
      const ran = await runDueTimers({ timers, runStore: env.store, handlers, nowIso: time.iso() });
      expect(ran).toEqual(["trigger.reconcile:schedule"]);
      expect(onFire).not.toHaveBeenCalled();
      const storeId = triggerStoreId(env.wireRoot, "schedule-every-minute");
      expect((await env.store.getTrigger(LOCAL_OWNER, storeId))?.next_run_at).toBe("2026-01-01T00:01:00.000Z");
      expect(await timers.nextDueAt(), "the schedule timer is due at next_run_at").toBe("2026-01-01T00:01:00.000Z");
      expect(await env.store.getTrigger(LOCAL_OWNER, triggerStoreId(env.wireRoot, "schedule-off"))).toBeNull();

      time.set("2026-01-01T00:01:00.000Z");
      await runDueTimers({ timers, runStore: env.store, handlers, nowIso: time.iso() });
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire).toHaveBeenCalledWith({ triggerId: "schedule-every-minute", project_root: env.wireRoot, owner: LOCAL_OWNER });
      expect((await env.store.getTrigger(LOCAL_OWNER, storeId))?.next_run_at).toBe("2026-01-01T00:02:00.000Z");
      expect(await timers.nextDueAt()).toBe("2026-01-01T00:02:00.000Z");

      await runDueTimers({ timers, runStore: env.store, handlers, nowIso: time.iso() });
      expect(onFire, "nothing is due until the next occurrence").toHaveBeenCalledTimes(1);
    } finally {
      await env.cleanup();
    }
  });

  it("cancels the timer at the next reconcile when the trigger is disabled or removed", async () => {
    for (const change of ["disable", "remove"] as const) {
      const env = await setup([{ name: "every-minute.trigger.yaml", body: await fixtureBody(everyMinute) }]);
      try {
        const timers = new MemoryTimerStore();
        const time = clock(T0);
        const source = new ScheduleSource({
  owner: LOCAL_OWNER, store: env.store, cwd: env.root, timers, intervalMs: RECONCILE_MS, now: time.now });
        const onFire = vi.fn(async (_e: TriggerFireEvent) => {});
        const handlers = { "trigger.reconcile": () => source.reconcile(), "trigger.schedule": (t: Parameters<typeof source.fire>[0]) => source.fire(t) };
        await source.start(onFire);
        await runDueTimers({ timers, runStore: env.store, handlers, nowIso: time.iso() });
        expect(await timers.nextDueAt()).toBe("2026-01-01T00:00:30.000Z");

        const file = path.join(env.root, "triggers", "every-minute.trigger.yaml");
        if (change === "remove") await rm(file);
        else await writeFile(file, (await readFile(file, "utf8")).replace("enabled: true", "enabled: false"));

        time.set("2026-01-01T00:00:30.000Z");
        await runDueTimers({ timers, runStore: env.store, handlers, nowIso: time.iso() });
        // Only the next reconcile is left; the schedule timer due at 00:01:00 is gone.
        expect(await timers.nextDueAt()).toBe("2026-01-01T00:01:00.000Z");
        time.set("2026-01-01T00:01:00.000Z");
        await runDueTimers({ timers, runStore: env.store, handlers, nowIso: time.iso() });
        expect(onFire, change).not.toHaveBeenCalled();
      } finally {
        await env.cleanup();
      }
    }
  });

  it("an interval of 0 creates no timers and cancels the ones that exist", async () => {
    const env = await setup([{ name: "every-minute.trigger.yaml", body: await fixtureBody(everyMinute) }]);
    try {
      const timers = new MemoryTimerStore();
      const time = clock(T0);
      const storeId = triggerStoreId(env.wireRoot, "schedule-every-minute");
      const on = new ScheduleSource({
  owner: LOCAL_OWNER, store: env.store, cwd: env.root, timers, intervalMs: RECONCILE_MS, now: time.now });
      await on.start(async () => {});
      await runDueTimers({
        timers,
        runStore: env.store,
        handlers: { "trigger.reconcile": () => on.reconcile() },
        nowIso: time.iso(),
      });
      expect(await timers.nextDueAt()).toBeDefined();
      await on.stop();

      const off = new ScheduleSource({
  owner: LOCAL_OWNER, store: env.store, cwd: env.root, timers, intervalMs: 0, now: time.now });
      await off.start(async () => {});
      expect(await timers.nextDueAt(), `no timer left for ${storeId}`).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it("fires a trigger that came due while the Host was stopped exactly once, then computes the next run from the restart time", async () => {
    const env = await setup([
      {
        name: "yearly.trigger.yaml",
        body: "id: yearly\npipeline: hello\ntask: my-task\nkind: schedule\nschedule:\n  cron: \"0 0 1 1 *\"\n  timezone: UTC\nenabled: true\n",
      },
    ]);
    const timers = new MemoryTimerStore();
    const storeId = triggerStoreId(env.wireRoot, "yearly");
    try {
      // The previous run: seeded, with a timer, then the Host went away.
      const before = new ScheduleSource({
  owner: LOCAL_OWNER, store: env.store, cwd: env.root, timers, intervalMs: RECONCILE_MS });
      await before.start(async () => {});
      await runDueTimers({
        timers,
        runStore: env.store,
        handlers: { "trigger.reconcile": () => before.reconcile() },
        nowIso: new Date().toISOString(),
      });
      await before.stop();
      // Due while stopped: both the stored next run and its timer are in the past.
      await env.store.setTriggerNextRun(LOCAL_OWNER, storeId, "2025-01-01T00:00:00.000Z");
      await timers.set({
        owner: LOCAL_OWNER,
        timerId: `trigger.schedule:${storeId}`,
        kind: "trigger.schedule",
        dueAt: "2025-01-01T00:00:00.000Z",
        payload: { project_root: env.wireRoot, triggerId: "yearly" },
      });

      // Restart: a new source and a real driver on the real clock.
      const restartedAt = Date.now();
      const after = new ScheduleSource({
  owner: LOCAL_OWNER, store: env.store, cwd: env.root, timers, intervalMs: RECONCILE_MS });
      const driver = createLocalTimerDriver({
        store: timers,
        runStore: env.store,
        maxSleepMs: 50,
        handlers: Object.fromEntries(
          TIMER_KINDS.map((kind): [TimerKind, never] => [
            kind,
            ((t: Parameters<typeof after.fire>[0]) => (kind === "trigger.reconcile" ? after.reconcile() : after.fire(t))) as never,
          ]),
        ) as never,
      });
      const onFire = vi.fn(async (_e: TriggerFireEvent) => {});
      await after.start(onFire);
      await driver.start();
      try {
        await vi.waitFor(() => expect(onFire).toHaveBeenCalledTimes(1), { timeout: 5000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(onFire, "exactly once, not once per missed occurrence").toHaveBeenCalledTimes(1);
        const next = (await env.store.getTrigger(LOCAL_OWNER, storeId))?.next_run_at;
        expect(Date.parse(next!)).toBeGreaterThan(restartedAt);
        expect(new Date(next!).toISOString().slice(5, 16), "next Jan 1 00:00 after the restart").toBe("01-01T00:00");
        expect(await timers.nextDueAt(), "the next reconcile or the next occurrence is queued").toBeDefined();
      } finally {
        await driver.stop();
      }
    } finally {
      await env.cleanup();
    }
  });
});

describe("GitHub poll triggers on durable timers", () => {
  function pollSource(env: Awaited<ReturnType<typeof setup>>, timers: MemoryTimerStore, intervalMs: number) {
    const listPulls = vi.fn(async () => ({ status: 304, items: [] }));
    const client: GithubPollClient = { listPulls };
    const source = new GithubPollSource({
      owner: LOCAL_OWNER,
      store: env.store,
      cwd: env.root,
      timers,
      intervalMs,
      env: { GH_TOKEN: "token" },
      createGithubClient: () => client,
    });
    return { source, listPulls };
  }

  it("gives each trigger a recurring poll timer and cancels it when the trigger goes away", async () => {
    const env = await setup([{ name: "github.trigger.yaml", body: await fixtureBody(githubFixture) }]);
    try {
      const timers = new MemoryTimerStore();
      const { source, listPulls } = pollSource(env, timers, 60_000);
      const handlers = {
        "trigger.reconcile": () => source.reconcile(),
        "trigger.github_poll": (t: Parameters<typeof source.poll>[0]) => source.poll(t),
      };
      await source.start(async () => {});
      const now = Date.now();
      const ran = await runDueTimers({ timers, runStore: env.store, handlers, nowIso: new Date(now + 5_000).toISOString() });
      expect(ran).toEqual(["trigger.reconcile:github_poll", expect.stringMatching(/^trigger\.github_poll:/)]);
      expect(listPulls).toHaveBeenCalledTimes(1);
      expect(Date.parse((await timers.nextDueAt())!), "re-armed one interval out").toBeGreaterThanOrEqual(now + 59_000);

      await rm(path.join(env.root, "triggers", "github.trigger.yaml"));
      // The next reconcile cancels the poll timer for the removed trigger.
      await runDueTimers({ timers, runStore: env.store, handlers, nowIso: new Date(now + 61_000).toISOString() });
      expect(listPulls).toHaveBeenCalledTimes(1);
      await runDueTimers({ timers, runStore: env.store, handlers, nowIso: new Date(now + 200_000).toISOString() });
      expect(listPulls).toHaveBeenCalledTimes(1);
    } finally {
      await env.cleanup();
    }
  });

  it("a later reconcile does not set an armed poll timer again", async () => {
    const env = await setup([{ name: "github.trigger.yaml", body: await fixtureBody(githubFixture) }]);
    try {
      const timers = new MemoryTimerStore();
      const pollSets: string[] = [];
      const originalSet = timers.set.bind(timers);
      timers.set = async (timer) => {
        if (timer.kind === "trigger.github_poll") pollSets.push(timer.dueAt);
        return originalSet(timer);
      };
      const { source } = pollSource(env, timers, 60_000);
      await source.start(async () => {});
      const reconcile = { "trigger.reconcile": () => source.reconcile() };
      const now = Date.now();
      await runDueTimers({ timers, runStore: env.store, handlers: reconcile, nowIso: new Date(now + 5_000).toISOString() });
      expect(pollSets, "first reconcile arms the new trigger").toHaveLength(1);
      await runDueTimers({ timers, runStore: env.store, handlers: reconcile, nowIso: new Date(now + 70_000).toISOString() });
      expect(pollSets, "second reconcile leaves it alone").toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  it("an interval of 0 creates no timers and cancels the ones that exist", async () => {
    const env = await setup([{ name: "github.trigger.yaml", body: await fixtureBody(githubFixture) }]);
    try {
      const timers = new MemoryTimerStore();
      const on = pollSource(env, timers, 60_000).source;
      await on.start(async () => {});
      await runDueTimers({
        timers,
        runStore: env.store,
        handlers: { "trigger.reconcile": () => on.reconcile() },
        nowIso: new Date().toISOString(),
      });
      expect(await timers.nextDueAt()).toBeDefined();
      await on.stop();
      await pollSource(env, timers, 0).source.start(async () => {});
      expect(await timers.nextDueAt()).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });
});

describe("agent schedules on durable timers", () => {
  const fixtureList: AgentsFixture[] = [];
  afterEach(async () => {
    await Promise.all(fixtureList.splice(0).map((f) => f.cleanup()));
  });
  const dummyRunStore = {} as unknown as RunStore;

  it("keeps a timer at the stored next run, fires once when overdue, and does not re-arm once the agent is disabled", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    await service.create(
      project,
      agentInput("digest", { schedule: { cron: "0 9 * * *", timezone: "UTC", message: "Post the digest" } }),
      { source: "console" },
    );
    await service.setEnabled(project, "digest", true, { source: "console" });
    const timers = new MemoryTimerStore();
    const source = new AgentScheduleSource({
  owner: LOCAL_OWNER, service, projectRoot: project, timers, intervalMs: 100 * 24 * 3_600_000, now: () => time.now });
    const onFire = vi.fn(async () => undefined);
    const handlers = { "trigger.reconcile": () => source.reconcile(), "agent.schedule": (t: Parameters<typeof source.fire>[0]) => source.fire(t) };
    const run = () => runDueTimers({ timers, runStore: dummyRunStore, handlers, nowIso: time.now.toISOString() });

    await source.start(onFire);
    await run();
    expect(onFire).not.toHaveBeenCalled();
    expect(await service.schedules.nextRun(project, "digest")).toBe("2026-10-16T09:00:00.000Z");
    expect(await timers.nextDueAt()).toBe("2026-10-16T09:00:00.000Z");

    time.advance(3 * 24 * 60 * 60 * 1000); // the Host was "down" for three missed runs
    await run();
    expect(onFire).toHaveBeenCalledOnce();
    expect(onFire).toHaveBeenCalledWith({ agentId: "digest", message: "Post the digest", owner: LOCAL_OWNER, projectRoot: project });
    expect(await service.schedules.nextRun(project, "digest")).toBe("2026-10-19T09:00:00.000Z");
    expect(await timers.nextDueAt()).toBe("2026-10-19T09:00:00.000Z");

    await service.setEnabled(project, "digest", false, { source: "console" });
    time.advance(24 * 60 * 60 * 1000);
    await run();
    expect(onFire, "a disabled agent never fires again").toHaveBeenCalledOnce();
  });

  it("picks up a root listed after start when none was served, and retries a root whose timers could not be set", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    await service.create(project, agentInput("digest", { schedule: { cron: "0 9 * * *", timezone: "UTC", message: "Post the digest" } }), { source: "console" });
    await service.setEnabled(project, "digest", true, { source: "console" });
    let roots: AgentRoot[] = [];
    let failReconcileSets = 1;
    class FlakyTimers extends MemoryTimerStore {
      override async set(timer: Parameters<MemoryTimerStore["set"]>[0]): Promise<void> {
        if (timer.timerId === agentScheduleReconcileTimerId(project) && failReconcileSets > 0) {
          failReconcileSets -= 1;
          throw new Error("timer store unavailable");
        }
        return super.set(timer);
      }
    }
    const timers = new FlakyTimers();
    const logError = vi.fn();
    const set = new AgentScheduleSet({ owner: LOCAL_OWNER, roots: async () => roots, service, timers, intervalMs: 3_600_000, now: () => time.now, logError });
    const onFire = vi.fn(async () => undefined);
    const handlers = { "trigger.reconcile": (t: Parameters<typeof set.fire>[0]) => set.reconcile(t), "agent.schedule": (t: Parameters<typeof set.fire>[0]) => set.fire(t) };
    const run = () => runDueTimers({ timers, runStore: dummyRunStore, handlers, nowIso: time.now.toISOString() });

    await set.start(onFire);
    expect(await set.nextFireAt()).toBeNull();
    roots = [{ owner: LOCAL_OWNER, projectRoot: project }];
    time.advance(3_600_000);
    await run(); // the root list timer reads the new root; its first reconcile timer cannot be set
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("agent schedule start failed"));
    time.advance(3_600_000);
    await run(); // the next tick starts that root again
    expect(await service.schedules.nextRun(project, "digest")).toBe("2026-10-16T09:00:00.000Z");
    time.advance(24 * 60 * 60 * 1000);
    await run();
    expect(onFire).toHaveBeenCalledWith({ agentId: "digest", message: "Post the digest", owner: LOCAL_OWNER, projectRoot: project });
  });

  it("keeps the next fire across roots for a tick, until the roots or a definition change", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    await service.create(project, agentInput("digest", { schedule: { cron: "0 9 * * *", timezone: "UTC" } }), { source: "console" });
    await service.setEnabled(project, "digest", true, { source: "console" });
    const set = new AgentScheduleSet({ owner: LOCAL_OWNER, roots: async () => [{ owner: LOCAL_OWNER, projectRoot: project }], service, timers: new MemoryTimerStore(), intervalMs: 3_600_000, now: () => time.now });
    await set.start(async () => undefined);
    const reads = vi.spyOn(service, "scheduledAgents");
    expect(await set.nextFireAt()).toBe("2026-10-16T09:00:00.000Z");
    expect(await set.nextFireAt()).toBe("2026-10-16T09:00:00.000Z");
    expect(reads).toHaveBeenCalledTimes(1);
    await service.setEnabled(project, "digest", false, { source: "console" });
    expect(await set.nextFireAt()).toBeNull();
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("runs one source per (owner, root), routes fires by the timer's owner and root, and retires a root no longer listed", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    const bob = ownerScope("bob");
    const other = await mkdtemp(path.join(tmpdir(), "sf-agents-project-b-"));
    await mkdir(path.join(other, "agents"));
    const schedule = { schedule: { cron: "0 9 * * *", timezone: "UTC", message: "Post the digest" } };
    await service.create(project, agentInput("digest", schedule), { source: "console" });
    await service.setEnabled(project, "digest", true, { source: "console" });
    await runWithOwner(bob, async () => {
      await service.create(other, agentInput("digest", schedule), { source: "console" });
      await service.setEnabled(other, "digest", true, { source: "console" });
    });
    let roots: AgentRoot[] = [{ owner: LOCAL_OWNER, projectRoot: project }, { owner: bob, projectRoot: other }];
    const timers = new MemoryTimerStore();
    const set = new AgentScheduleSet({ owner: LOCAL_OWNER, roots: async () => roots, service, timers, intervalMs: 3_600_000, now: () => time.now });
    const cancel = vi.spyOn(timers, "cancel");
    const onFire = vi.fn(async () => undefined);
    const handlers = { "trigger.reconcile": (t: Parameters<typeof set.fire>[0]) => set.reconcile(t), "agent.schedule": (t: Parameters<typeof set.fire>[0]) => set.fire(t) };
    const run = () => runDueTimers({ timers, runStore: dummyRunStore, handlers, nowIso: time.now.toISOString() });
    try {
      await set.start(onFire);
      await run();
      expect(await runWithOwner(bob, () => service.schedules.nextRun(other, "digest"))).toBe("2026-10-16T09:00:00.000Z");
      expect(await service.schedules.nextRun(other, "digest"), "bob's next run is kept in bob's scope").toBeUndefined();

      time.advance(24 * 60 * 60 * 1000);
      await run();
      expect(onFire).toHaveBeenCalledTimes(2);
      expect(onFire).toHaveBeenCalledWith({ agentId: "digest", message: "Post the digest", owner: LOCAL_OWNER, projectRoot: project });
      expect(onFire).toHaveBeenCalledWith({ agentId: "digest", message: "Post the digest", owner: bob, projectRoot: other });

      roots = [{ owner: LOCAL_OWNER, projectRoot: project }];
      time.advance(2 * 3_600_000);
      await run();
      expect(cancel).toHaveBeenCalledWith(bob, agentScheduleReconcileTimerId(other));
      time.advance(24 * 60 * 60 * 1000);
      await run();
      expect(onFire.mock.calls.filter(([event]) => (event as { owner: { id: string } }).owner.id === "bob")).toHaveLength(1);
      expect(onFire.mock.calls.filter(([event]) => (event as { owner: { id: string } }).owner.id === "local")).toHaveLength(2);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("does not hold the driver while a scheduled turn runs, and does not start a second turn on top of it", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    await service.create(project, agentInput("digest", { schedule: { cron: "0 9 * * *", timezone: "UTC" } }), { source: "console" });
    await service.setEnabled(project, "digest", true, { source: "console" });
    const timers = new MemoryTimerStore();
    const source = new AgentScheduleSource({
  owner: LOCAL_OWNER, service, projectRoot: project, timers, intervalMs: 100 * 24 * 3_600_000, now: () => time.now });
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const onFire = vi.fn(() => turn);
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const handlers = { "trigger.reconcile": () => source.reconcile(), "agent.schedule": (t: Parameters<typeof source.fire>[0]) => source.fire(t) };
    const run = () => runDueTimers({ timers, runStore: dummyRunStore, handlers, nowIso: time.now.toISOString() });
    try {
      await source.start(onFire);
      await run();
      time.advance(24 * 60 * 60 * 1000);
      await run(); // returns although the turn has not finished
      expect(onFire).toHaveBeenCalledOnce();
      expect(await service.schedules.nextRun(project, "digest")).toBe("2026-10-17T09:00:00.000Z");
      time.advance(24 * 60 * 60 * 1000);
      await run();
      expect(onFire, "the previous turn is still running").toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining("previous turn still running"));
      finish();
      await turn;
      await new Promise((resolve) => setImmediate(resolve));
      time.advance(24 * 60 * 60 * 1000);
      await run();
      expect(onFire).toHaveBeenCalledTimes(2);
    } finally {
      logError.mockRestore();
    }
  });

  it("reconcile moves a schedule edited to fire sooner up, and cancels the timer of a disabled agent", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    await service.create(project, agentInput("digest", { schedule: { cron: "0 9 * * *", timezone: "UTC" } }), { source: "console" });
    await service.setEnabled(project, "digest", true, { source: "console" });
    const timers = new MemoryTimerStore();
    const source = new AgentScheduleSource({
  owner: LOCAL_OWNER, service, projectRoot: project, timers, intervalMs: 60_000, now: () => time.now });
    const handlers = { "trigger.reconcile": () => source.reconcile(), "agent.schedule": (t: Parameters<typeof source.fire>[0]) => source.fire(t) };
    const run = () => runDueTimers({ timers, runStore: dummyRunStore, handlers, nowIso: time.now.toISOString() });
    await source.start(async () => undefined);
    await run();
    expect(await service.schedules.nextRun(project, "digest")).toBe("2026-10-16T09:00:00.000Z");

    await service.schedules.setNextRun(project, "digest", "2026-10-20T09:00:00.000Z"); // a later stored run than the cron gives
    time.advance(60_000);
    await run();
    expect(await service.schedules.nextRun(project, "digest")).toBe("2026-10-16T09:00:00.000Z");

    await service.setEnabled(project, "digest", false, { source: "console" });
    time.advance(60_000);
    await run();
    // Only the next reconcile is left; the agent's timer is gone.
    expect(await timers.nextDueAt()).toBe(new Date(time.now.getTime() + 60_000).toISOString());
  });

  it("an interval of 0 creates no timers", async () => {
    const fixture = await agentsFixture();
    fixtureList.push(fixture);
    const { service, project, clock: time } = fixture;
    await service.create(project, agentInput("digest", { schedule: { cron: "* * * * *" } }), { source: "console" });
    await service.setEnabled(project, "digest", true, { source: "console" });
    const timers = new MemoryTimerStore();
    await new AgentScheduleSource({
  owner: LOCAL_OWNER, service, projectRoot: project, timers, intervalMs: 0, now: () => time.now }).start(async () => undefined);
    expect(await timers.nextDueAt()).toBeUndefined();
  });
});
