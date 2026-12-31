import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCompletedOnlyStageHandle, type StagePort } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { loadPipeline } from "../src/config/loadPipeline.js";
import type { StageflowHost } from "../src/host/index.js";
import { isConfinedOwner } from "../src/owner/context.js";
import type { OwnerScope } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { okEnvelope } from "./helpers/envelopes.js";
import {
  ALICE,
  HOST_OWNER,
  caller,
  memoryStores,
  onCleanup,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

/** Work the Host starts or resumes later, with no request of the run's owner, is still that owner's work. */

const saved = { ...process.env };

beforeEach(async () => {
  process.env.STAGEFLOW_HOME = await realpath(await scratch("sf-later-home-"));
  process.env.STAGEFLOW_TRIGGER_TICK_INTERVAL_MS = "0";
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  await runCleanups();
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  resetGlobalStageflowHomeForTests();
});

/** Notes whether each opened stage ran as confined work, and holds every stage until released. */
function probe() {
  const confined: boolean[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  onCleanup(async () => release());
  const agent: StagePort = {
    openStage(input) {
      confined.push(isConfinedOwner());
      return createCompletedOnlyStageHandle({
        stageId: input.stage.id,
        run: async () => {
          await gate;
          return { ok: true as const, envelope: okEnvelope("ok") };
        },
      });
    },
    async runStage() {
      throw new Error("not used");
    },
  };
  return { agent, confined, release };
}

const io = "    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n";
const stage = (id: string, extra: string) => `  - id: ${id}\n    system_prompt: Say hello.\n${extra}${io}`;

async function ownerProject(host: StageflowHost, owner: OwnerScope) {
  const root = await project("sf-later-project-");
  await writeFile(path.join(root, "work.pipeline.yaml"), `id: work\nmodel: faux-embedded/agent-model\nstages:\n${stage("first", "")}`);
  await writeFile(path.join(root, "two.pipeline.yaml"), `id: two\nmodel: faux-embedded/agent-model\nstages:\n${stage("first", "    entry: true\n    route:\n      - to: second\n")}${stage("second", "")}`);
  await writeFile(path.join(root, "work.task.yaml"), "id: work\ngoal: Do the work.\n");
  await writeFile(path.join(root, "repo.task.yaml"), "id: repo\ngoal: Do the work.\nrepository: acme/private\nref: main\n");
  expect((await caller(host, owner)("POST", "/api/projects", { project_root: root })).status).toBe(200);
  const start = async (task = "work.task.yaml") => {
    const started = await host.manager.startRun({ owner, projectRoot: root, pipeline: path.join(root, "work.pipeline.yaml"), task: path.join(root, task) });
    if (!started.ok) throw new Error(started.reason);
    return started;
  };
  return { root, start };
}

/** Stands in for `git`, noting the sign-in each clone ran with; no call leaves the machine. */
async function gitShim(): Promise<() => Promise<string[]>> {
  const bin = await scratch("sf-later-git-");
  const seen = path.join(bin, "seen");
  await writeFile(path.join(bin, "git"), `#!/bin/sh\n[ "$1" = clone ] && echo "token=$GITHUB_TOKEN home=$HOME" >> '${seen}'\nexit 128\n`);
  await chmod(path.join(bin, "git"), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  return async () => (await readFile(seen, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

describe("a queued run another owner's work makes room for", () => {
  for (const [queued, holder] of [[ALICE, HOST_OWNER], [HOST_OWNER, ALICE]] as const) {
    it(`of ${queued.id}, after ${holder.id}'s run, clones with ${queued.id}'s own sign-in`, async () => {
      process.env.GITHUB_TOKEN = "host-github-value";
      process.env.HOME = await scratch("sf-later-userhome-");
      process.env.STAGEFLOW_MAX_CONCURRENT_RUNS = "1";
      const clones = await gitShim();
      const held = probe();
      const host = await startHost(await project("sf-later-root-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, agent: held.agent });
      const first = await (await ownerProject(host, holder)).start();
      expect((await (await ownerProject(host, queued)).start("repo.task.yaml")).queued).toBe(true);

      held.release();
      await first.done;
      await poll(async () => (await clones()).length > 0, "the queued run clones");

      expect((await clones())[0]).toEqual(
        queued === HOST_OWNER
          ? `token=host-github-value home=${process.env.HOME}`
          : `token= home=${path.join(process.env.STAGEFLOW_HOME!, "git-anonymous")}`,
      );
    });
  }
});

describe("a run the Host resumes when called outside a request", () => {
  it("is confined for another owner when its schedule had stalled", async () => {
    const work = probe();
    const stores = memoryStores(await scratch("sf-later-ws-"), new MemoryAgentStore(), new MemoryTimerStore());
    const host = await startHost(await project("sf-later-root-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, agent: work.agent, stores });
    const { root } = await ownerProject(host, ALICE);
    const { dag } = await loadPipeline(path.join(root, "two.pipeline.yaml"), root);
    const run = await stores.run!.createRun({
      owner: ALICE,
      pipelineId: "two",
      taskYaml: "id: work\ngoal: Do the work.\n",
      taskId: "work",
      pipelinePath: path.join(root, "two.pipeline.yaml"),
      projectRoot: root,
      pipelineDag: { ...dag, stage_ids: dag.nodes.map((node) => node.id) },
      status: "running",
    });
    await stores.run!.createStageExecution(ALICE, run.runId, "first");
    await stores.run!.appendStageEvent(ALICE, run.runId, "first", { event: "started" });
    await stores.run!.writeEnvelope(ALICE, run.runId, "first", okEnvelope("first"));
    await stores.run!.appendStageEvent(ALICE, run.runId, "first", { event: "succeeded" });

    expect(await host.manager.resumeStalledSchedules()).toEqual([{ runId: run.runId }]);
    await poll(async () => work.confined.length > 0, "the resumed stage opens");
    expect(work.confined).toEqual([true]);
  });

  it("is confined for another owner on the next engine", async () => {
    process.env.SF_ENGINE = "next";
    const work = probe();
    const stores = memoryStores(await scratch("sf-later-ws-"), new MemoryAgentStore(), new MemoryTimerStore());
    const options = { resolveOwner, agent: work.agent, stores, blobs: new MemoryBlobStore() };
    const hostRoot = await project("sf-later-root-");
    const first = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), options);
    // Up before the run starts, so it holds no loop for it.
    const second = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), options);
    await (await ownerProject(first, ALICE)).start();
    await poll(async () => work.confined.length === 1, "the stage opens");

    first.manager.dropNextEngineLoops();
    await second.manager.resumeNextEngineRuns();
    await poll(async () => work.confined.length === 2, "the resumed stage opens");
    expect(work.confined).toEqual([true, true]);
  });
});
