import { createHmac } from "node:crypto";
import { cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { ChannelSecretStore } from "../src/channels/secretStore.js";
import { createFileSecretSource } from "../src/secrets/fileSecretSource.js";
import { globalCredentialRoot } from "../src/project/globalHome.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { TimerRecord } from "../src/timers/timerStore.js";
import {
  ALICE,
  BOB,
  caller,
  HOST_OWNER,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

/** A pipeline catalog with a schedule trigger that fires every second. */
async function catalog(root: string, schedule = true): Promise<void> {
  for (const dir of ["pipelines", "stages", "tasks", "triggers"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n",
  );
  await writeFile(path.join(root, "pipelines", "hello.pipeline.yaml"), "id: hello\nstages:\n  - id: clarify\n    uses: ../stages/clarify.yaml\n");
  await cp(path.join(FIXTURES_ROOT, "stages", "clarify.yaml"), path.join(root, "stages", "clarify.yaml"));
  await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
  if (schedule) {
    await writeFile(
      path.join(root, "triggers", "tick.trigger.yaml"),
      'id: tick\npipeline: hello\ntask: my-task\nkind: schedule\nschedule:\n  cron: "* * * * * *"\nenabled: true\n',
    );
  }
}

/** Remembers every timer set, to see whose timers a source keeps. */
class RecordingTimerStore extends MemoryTimerStore {
  readonly seen: TimerRecord[] = [];
  override async set(timer: TimerRecord): Promise<void> {
    this.seen.push(timer);
    await super.set(timer);
  }
}

async function runsOf(host: Awaited<ReturnType<typeof startHost>>, owner: OwnerScope) {
  return (await host.store.listRuns(owner)).filter((run) => run.pipeline_id === "hello");
}

async function triggerHost() {
  const timers = new RecordingTimerStore();
  const hostRoot = await project("sf-trig-host-");
  await catalog(hostRoot);
  // Reconcile often, so an owner that registers a root after boot gets its trigger sources quickly.
  const host = await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "100", SF_ENGINE: "next" }, () =>
    startHost(hostRoot, new MemoryAgentStore(), timers, { resolveOwner }),
  );
  const rootA = await project("sf-trig-a-");
  const rootB = await project("sf-trig-b-");
  const asHost = caller(host, HOST_OWNER);
  const asAlice = caller(host, ALICE);
  const asBob = caller(host, BOB);
  return { host, timers, hostRoot, rootA, rootB, asHost, asAlice, asBob };
}

describe("pipeline triggers on an embedded Host serving several owners", () => {
  it("fires each owner's schedule triggers as that owner, from the roots it owns, and a shared catalog's for nobody", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const { host, timers, hostRoot, rootA, rootB, asHost, asAlice, asBob } = await triggerHost();
      expect((await asHost("POST", "/api/projects", { project_root: hostRoot })).status).toBe(200);
      const shared = await realpath(await scratch("sf-trig-shared-"));
      await catalog(rootA);
      await catalog(rootB, false);
      await catalog(shared);
      expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
      expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
      // The Host owner registers a folder Alice has, which makes it a shared catalog.
      for (const call of [asAlice, asHost]) expect((await call("POST", "/api/projects", { project_root: shared })).status).toBe(200);

      // The Host owner's default root and Alice's root each fire; Bob's root has no schedule.
      await poll(async () => (await runsOf(host, ALICE)).length > 0, "Alice's schedule fires");
      await poll(async () => (await runsOf(host, HOST_OWNER)).length > 0, "the Host owner's schedule fires");
      const aliceRuns = await runsOf(host, ALICE);
      expect(aliceRuns.every((run) => run.project_root === rootA)).toBe(true);
      expect((await runsOf(host, HOST_OWNER)).every((run) => run.project_root === hostRoot)).toBe(true);
      expect(await runsOf(host, BOB)).toEqual([]);

      // Each owner's timers are its own, and the shared catalog's trigger has none for anybody.
      const timerRoots = (owner: OwnerScope) => [
        ...new Set(
          timers.seen
            .filter((timer) => timer.owner.id === owner.id && timer.kind === "trigger.schedule")
            .map((timer) => (timer.payload as { project_root: string }).project_root),
        ),
      ];
      expect(timerRoots(ALICE)).toEqual([rootA]);
      expect(timerRoots(BOB)).toEqual([]);
      for (const owner of [ALICE, BOB, HOST_OWNER]) expect(timerRoots(owner)).not.toContain(shared);

      // Bob sees none of Alice's runs or trigger state.
      const bobsRuns = await asBob("GET", "/api/runs");
      expect((bobsRuns.body.runs as Array<{ project_root?: string }>).some((run) => run.project_root === rootA)).toBe(false);
      expect((await asBob("GET", `/api/triggers/tick/status${at(rootA)}`)).status).toBeGreaterThanOrEqual(400);
    });
  });

  it("fires a webhook as the owner of the trigger's root, with that owner's secret, whoever the request names", async () => {
    await withEnv({ SF_ENGINE: "next", STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
      const { host, rootA, rootB, asAlice, asBob } = await triggerHost();
      await catalog(rootA, false);
      await catalog(rootB, false);
      expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
      expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
      const hook = (root: string, secret: string) => ({
        project_root: root,
        directory: "triggers",
        id: "hook",
        pipeline: "hello",
        task: "my-task",
        kind: "event",
        event: { source: "webhook", config: { header: "x-signature" } },
        secret,
      });
      // The same trigger id in two owners' roots keeps two secrets.
      expect((await asAlice("POST", "/api/triggers", hook(rootA, "alice-hook-secret"))).status).toBe(201);
      expect((await asBob("POST", "/api/triggers", hook(rootB, "bob-hook-secret"))).status).toBe(201);
      const credentials = createFileSecretSource({ credentialRoot: globalCredentialRoot(), home: globalCredentialRoot() });
      expect(await new ChannelSecretStore(credentials, ALICE).get("trigger.hook.secret")).toBe("alice-hook-secret");
      expect(await new ChannelSecretStore(credentials, BOB).get("trigger.hook.secret")).toBe("bob-hook-secret");
      expect(await new ChannelSecretStore(credentials, HOST_OWNER).has("trigger.hook.secret")).toBe(false);

      const deliver = (owner: OwnerScope, root: string, secret: string) => {
        const body = JSON.stringify({ action: "opened" });
        return fetch(`${host.url}/api/triggers/hook/webhook${at(root)}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-owner": owner.id, "x-signature": sign(secret, body) },
          body,
        });
      };
      // Bob's request to Alice's root is checked against Alice's secret, and fires as Alice.
      expect((await deliver(BOB, rootA, "bob-hook-secret")).status).toBe(401);
      const fired = await deliver(BOB, rootA, "alice-hook-secret");
      expect(fired.status).toBe(201);
      const { runId } = (await fired.json()) as { runId: string };
      expect((await host.store.readRunMeta(ALICE, runId)).project_root).toBe(rootA);
      await expect(host.store.readRunMeta(BOB, runId)).rejects.toThrow(/Run not found/);
      expect(await runsOf(host, BOB)).toEqual([]);

      // A trigger file in Alice's root is never listed for Bob.
      const bobsTriggers = await asBob("GET", "/api/triggers");
      expect(JSON.stringify(bobsTriggers.body)).not.toContain(rootA);
      expect(await readFile(path.join(rootA, "triggers", "hook.trigger.yaml"), "utf8")).toContain("store:trigger.hook.secret");
    });
  });

  it("refuses a webhook into a shared catalog root, whose triggers are nobody's", async () => {
    await withEnv({ SF_ENGINE: "next", STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
      const { host, asHost, asAlice } = await triggerHost();
      const shared = await realpath(await scratch("sf-trig-shared-hook-"));
      await catalog(shared, false);
      await writeFile(
        path.join(shared, "triggers", "hook.trigger.yaml"),
        "id: hook\npipeline: hello\ntask: my-task\nkind: event\nenabled: true\nevent:\n  source: webhook\n  config:\n    secretRef: SHARED_HOOK_SECRET\n    header: x-signature\n",
      );
      for (const call of [asAlice, asHost]) expect((await call("POST", "/api/projects", { project_root: shared })).status).toBe(200);
      await withEnv({ SHARED_HOOK_SECRET: "shared-secret" }, async () => {
        const body = "{}";
        const response = await fetch(`${host.url}/api/triggers/hook/webhook${at(shared)}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-owner": ALICE.id, "x-signature": sign("shared-secret", body) },
          body,
        });
        expect(response.status).toBe(404);
      });
      // Each owner may still fire it by hand, as itself.
      const started = await asAlice("POST", `/api/triggers/hook/fire${at(shared)}`, {});
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      expect((await host.store.readRunMeta(ALICE, String(started.body.runId))).project_root).toBe(shared);
    });
  });

  it("keeps a plain local Host's triggers as they were", async () => {
    await withEnv({ SF_ENGINE: "next", STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "100" }, async () => {
      const hostRoot = await project("sf-trig-local-");
      await catalog(hostRoot);
      const host = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore());
      expect((await caller(host)("POST", "/api/projects", { project_root: hostRoot })).status).toBe(200);
      await poll(async () => (await host.store.listRuns(LOCAL_OWNER)).some((run) => run.pipeline_id === "hello"), "the local schedule fires");
    });
  });
});
