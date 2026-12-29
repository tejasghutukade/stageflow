import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import { scriptedFakeAgent, type FakeAgentBehavior } from "../src/agent/fakeAgent.js";
import type { StageHandle, StageRunInput } from "../src/agent/port.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStore, sqliteConnectionFromStore } from "../src/runstore/createStore.js";
import { applySchemaThrough } from "./helpers/schemaAtVersion.js";
import { loadRunContext } from "../src/runtime/resumeReconstruct.js";
import { gatedAgent } from "./helpers/admissionAgents.js";
import { pinPipelineRevision } from "../src/runtime/pinCatalogRevision.js";
import { resolveStoreRoot } from "../src/runstore/paths.js";
import { RunManager } from "../src/runtime/runManager.js";
import { RUN_REVISION_MISSING } from "../src/runtime/runRevision.js";
import { runStageWorker } from "../src/runtime/stageWorker.js";
import { failEnvelope, okEnvelope } from "./helpers/envelopes.js";
import { waitFor } from "./helpers/waitFor.js";

const IO = [
  "io:",
  "  input:",
  "    schema:",
  "      type: object",
  "  output:",
  "    schema:",
  "      type: object",
];

const MODEL = "anthropic/claude-sonnet-4-5";

type Seen = { stage: string; prompt: string; goal: string };

function recordingAgent(behaviors: Record<string, FakeAgentBehavior[]>) {
  const seen: Seen[] = [];
  const counts = new Map<string, number>();
  const agent = {
    openStage(input: StageRunInput) {
      seen.push({ stage: input.stage.id, prompt: input.stage.system_prompt, goal: input.task.goal });
      const index = counts.get(input.stage.id) ?? 0;
      counts.set(input.stage.id, index + 1);
      const behavior = behaviors[input.stage.id]?.[index] ?? { type: "never_emit" as const };
      return scriptedFakeAgent([behavior]).openStage(input);
    },
    async runStage(input: StageRunInput) {
      const handle = agent.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") return { ok: false as const, reason: "wait" };
      return event.result;
    },
  };
  return { seen, agent };
}

async function writeProject(root: string): Promise<{ pipeline: string; task: string; gateFile: string }> {
  await mkdir(path.join(root, "stages"), { recursive: true });
  await mkdir(path.join(root, "tasks"), { recursive: true });
  const gateFile = path.join(root, "stages", "gate.yaml");
  await writeFile(
    gateFile,
    ["id: gate", "system_prompt: ORIGINAL gate prompt", `model: ${MODEL}`, "gate_kinds:", "  - free_text", ...IO, ""].join("\n"),
  );
  const pipeline = path.join(root, "p.pipeline.yaml");
  await writeFile(
    pipeline,
    [
      "id: pin-demo",
      "stages:",
      "  - id: gate",
      "    entry: true",
      "    uses: stages/gate.yaml",
      "    route:",
      "      - to: after",
      "  - id: after",
      "    system_prompt: ORIGINAL after prompt",
      `    model: ${MODEL}`,
      ...IO.map((line) => `    ${line}`),
      "",
    ].join("\n"),
  );
  const task = path.join(root, "tasks", "t.task.yaml");
  await writeFile(task, "id: t\ngoal: ORIGINAL goal\n");
  return { pipeline, task, gateFile };
}

async function writeRetryProject(root: string): Promise<{ pipeline: string; task: string }> {
  await mkdir(path.join(root, "tasks"), { recursive: true });
  const pipeline = path.join(root, "work.pipeline.yaml");
  await writeFile(
    pipeline,
    [
      "id: pin-work",
      "stages:",
      "  - id: work",
      "    entry: true",
      "    system_prompt: ORIGINAL work prompt",
      `    model: ${MODEL}`,
      ...IO.map((line) => `    ${line}`),
      "",
    ].join("\n"),
  );
  const task = path.join(root, "tasks", "t.task.yaml");
  await writeFile(task, "id: t\ngoal: ORIGINAL goal\n");
  return { pipeline, task };
}

const answer = { promptId: "q1", kind: "free_text" as const, text: "go" };
const prompt = { kind: "free_text" as const, id: "q1", message: "Proceed?" };

async function startGated(root: string, store: ReturnType<typeof createRunStore>) {
  const files = await writeProject(root);
  const { seen, agent } = recordingAgent({
    gate: [{ type: "wait_then_emit", waitRequests: [prompt], envelope: okEnvelope("gate-ok") }],
    after: [{ type: "emit", envelope: okEnvelope("after-ok") }],
  });
  const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
  const started = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
  if (!started.ok) throw new Error(`start failed: ${started.reason}`);
  await waitFor(async () => {
    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    return detail.stages.find((s) => s.stage_id === "gate")?.status === "waiting_for_input";
  });
  return { ...files, seen, manager, runId: started.runId };
}

async function editEverything(files: { pipeline: string; task: string; gateFile: string }): Promise<void> {
  const text = await readFile(files.pipeline, "utf8");
  await writeFile(files.pipeline, text.replace("ORIGINAL after prompt", "EDITED after prompt"));
  await rm(files.gateFile);
  await writeFile(files.task, "id: t\ngoal: EDITED goal\n");
}

describe("runs pin a catalog revision", () => {
  let root: string;
  let store: ReturnType<typeof createRunStore>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "sf-revpin-proj-"));
    store = createRunStore({ rootDir: await mkdtemp(path.join(tmpdir(), "sf-revpin-store-")) });
  });

  it("continues with the original pipeline and task after files change at a gate", async () => {
    const run = await startGated(root, store);
    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.catalog_revision).toMatch(/^sha256:[0-9a-f]{64}$/);

    await editEverything(run);
    const delivered = await run.manager.deliverAnswer(run.runId, "gate", answer);
    expect(delivered.ok).toBe(true);
    await waitFor(async () => (await store.readRun(LOCAL_OWNER, run.runId)).status === "succeeded");

    const after = run.seen.filter((s) => s.stage === "after");
    expect(after).toHaveLength(1);
    expect(after[0]!.prompt).toBe("ORIGINAL after prompt");
    expect(after[0]!.goal).toBe("ORIGINAL goal");
    expect((await store.readRun(LOCAL_OWNER, run.runId)).catalog_revision).toBe(meta.catalog_revision);
  });

  it("retries a failed stage with the original pipeline", async () => {
    const files = await writeRetryProject(root);
    const { seen, agent } = recordingAgent({
      work: [
        { type: "emit", envelope: failEnvelope("nope") },
        { type: "emit", envelope: okEnvelope("work-ok") },
      ],
    });
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const started = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
    if (!started.ok) throw new Error(started.reason);
    await waitFor(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages.find((s) => s.stage_id === "work")?.status === "failed");

    const text = await readFile(files.pipeline, "utf8");
    await writeFile(files.pipeline, text.replace("ORIGINAL work prompt", "EDITED work prompt"));
    await writeFile(files.task, "id: t\ngoal: EDITED goal\n");
    const retry = await manager.retryStage(started.runId, "work");
    expect(retry).toMatchObject({ ok: true });

    const prompts = seen.filter((s) => s.stage === "work");
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts.map((p) => p.prompt)).toEqual(prompts.map(() => "ORIGINAL work prompt"));
    expect(prompts.map((p) => p.goal)).toEqual(prompts.map(() => "ORIGINAL goal"));
  });

  it("loads the pinned pipeline without touching the disk", async () => {
    const run = await startGated(root, store);
    await rm(root, { recursive: true, force: true });
    const context = await loadRunContext(store, LOCAL_OWNER, run.runId, path.join(root, "gone"));
    expect(context.loaded.stages.find((s) => s.id === "after")?.system_prompt).toBe("ORIGINAL after prompt");
    expect(context.loaded.stages.find((s) => s.id === "gate")?.system_prompt).toBe("ORIGINAL gate prompt");
    expect(context.task.goal).toBe("ORIGINAL goal");
  });

  it("fails with RUN_REVISION_MISSING when the stored revision is gone, and never reads the files", async () => {
    const run = await startGated(root, store);
    const db = sqliteConnectionFromStore(store)!;
    db.prepare("DELETE FROM catalog_revisions").run();
    await expect(loadRunContext(store, LOCAL_OWNER, run.runId, root)).rejects.toMatchObject({ code: RUN_REVISION_MISSING });

    await rm(root, { recursive: true, force: true });
    await expect(loadRunContext(store, LOCAL_OWNER, run.runId, root)).rejects.toThrow(RUN_REVISION_MISSING);
  });

  it("stores one revision for two runs of the same files", async () => {
    const files = await writeRetryProject(root);
    const { agent } = recordingAgent({ work: [{ type: "emit", envelope: okEnvelope("a") }, { type: "emit", envelope: okEnvelope("b") }] });
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const first = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
    const second = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
    if (!first.ok || !second.ok) throw new Error("start failed");
    const a = (await store.readRunMeta(LOCAL_OWNER, first.runId)).catalog_revision;
    const b = (await store.readRunMeta(LOCAL_OWNER, second.runId)).catalog_revision;
    expect(a).toBeDefined();
    expect(a).toBe(b);
    const db = sqliteConnectionFromStore(store)!;
    expect(db.prepare("SELECT count(*) AS n FROM catalog_revisions").get()).toEqual({ n: 1 });

    await writeFile(files.pipeline, (await readFile(files.pipeline, "utf8")).replace("ORIGINAL", "CHANGED"));
    const third = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
    if (!third.ok) throw new Error("start failed");
    expect((await store.readRunMeta(LOCAL_OWNER, third.runId)).catalog_revision).not.toBe(a);
    expect(db.prepare("SELECT count(*) AS n FROM catalog_revisions").get()).toEqual({ n: 2 });
  });

  it("pins an inline pipeline and reloads it from the stored revision", async () => {
    const files = await writeRetryProject(root);
    const { agent } = recordingAgent({ work: [{ type: "emit", envelope: okEnvelope("a") }] });
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: files.task,
      pipeline: {
        id: "inline-demo",
        stages: [{ id: "work", entry: true, system_prompt: "inline prompt", model: MODEL, io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } } }],
      },
    } as Parameters<RunManager["startRun"]>[0]);
    if (!started.ok) throw new Error(started.reason);
    const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
    expect(meta.catalog_revision).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await store.readRun(LOCAL_OWNER, started.runId)).catalog_revision).toBe(meta.catalog_revision);
    const context = await loadRunContext(store, LOCAL_OWNER, started.runId, root);
    expect(context.loaded.stages[0]!.system_prompt).toBe("inline prompt");
  });

  it("runs the pinned revision when a queued run is activated after the files changed", async () => {
    const files = await writeRetryProject(root);
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = gatedAgent(gate);
    const agent = {
      openStage(input: StageRunInput) {
        seen.push(input.stage.system_prompt);
        return held.openStage(input);
      },
      runStage: held.runStage.bind(held),
    };
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root, maxConcurrent: 1 });
    const first = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
    const queued = await manager.startRun({ owner: LOCAL_OWNER, pipeline: files.pipeline, task: files.task });
    if (!first.ok || !queued.ok) throw new Error("start failed");
    expect(queued.queued).toBe(true);
    const pinned = (await store.readRunMeta(LOCAL_OWNER, queued.runId)).catalog_revision;

    await writeFile(files.pipeline, (await readFile(files.pipeline, "utf8")).replace("ORIGINAL work prompt", "EDITED work prompt"));
    release();
    await queued.done;

    expect((await store.readRunMeta(LOCAL_OWNER, queued.runId)).status).toBe("succeeded");
    expect((await store.readRunMeta(LOCAL_OWNER, queued.runId)).catalog_revision).toBe(pinned);
    expect(seen).toEqual(["ORIGINAL work prompt", "ORIGINAL work prompt"]);
  });

  it("fails a stalled run with RUN_REVISION_MISSING when its revision is gone at Host start", async () => {
    const files = await writeProject(root);
    const pin = await pinPipelineRevision({ store, owner: LOCAL_OWNER, projectRoot: root, pipelineFile: files.pipeline });
    const loaded = (await store.revisions.getPipelineRevision(LOCAL_OWNER, pin!.hash))!.revision.compiled.loaded;
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "pin-demo",
      taskYaml: "id: t\ngoal: ORIGINAL goal\n",
      taskId: "t",
      pipelinePath: files.pipeline,
      projectRoot: root,
      pipelineDag: { ...loaded.dag, stage_ids: loaded.dag.nodes.map((n) => n.id) },
      catalogRevision: pin!.hash,
    });
    await store.createStageExecution(LOCAL_OWNER, run.runId, "gate");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "gate", { event: "started" });
    await store.writeEnvelope(LOCAL_OWNER, run.runId, "gate", okEnvelope("gate-ok"));
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "gate", { event: "succeeded" });
    sqliteConnectionFromStore(store)!.prepare("DELETE FROM catalog_revisions").run();

    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent: recordingAgent({}).agent, store, cwd: root });
    await manager.resumeStalledSchedules();

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("failed");
    const failed = detail.stages.flatMap((st) => st.events).find((e) => e.event === "failed");
    expect(failed).toMatchObject({ reason: expect.stringContaining(RUN_REVISION_MISSING) });
  });

  it("keeps resuming a run from before revisions from its files", async () => {
    const files = await writeRetryProject(root);
    const legacyRoot = await mkdtemp(path.join(tmpdir(), "sf-revpin-legacy-"));
    await mkdir(resolveStoreRoot(legacyRoot), { recursive: true });
    const seed = new Database(path.join(resolveStoreRoot(legacyRoot), "state.db"));
    applySchemaThrough(seed, 33);
    const now = new Date().toISOString();
    seed
      .prepare(
        `INSERT INTO runs (run_id, pipeline_id, task_yaml, status, created_at, updated_at, pipeline_path, project_root)
         VALUES ('legacy-run', 'pin-work', 'id: t\ngoal: stored goal\n', 'running', ?, ?, ?, ?)`,
      )
      .run(now, now, files.pipeline, root);
    seed.close();

    const legacy = createRunStore({ rootDir: legacyRoot });
    expect((await legacy.readRunMeta(LOCAL_OWNER, "legacy-run")).catalog_revision).toBeUndefined();
    await writeFile(files.pipeline, (await readFile(files.pipeline, "utf8")).replace("ORIGINAL work prompt", "EDITED work prompt"));
    const context = await loadRunContext(legacy, LOCAL_OWNER, "legacy-run", root);
    expect(context.loaded.stages[0]!.system_prompt).toBe("EDITED work prompt");
    expect(context.task.goal).toBe("stored goal");
  });
});

describe("runs pin a catalog revision in the stage worker", () => {
  let previousHome: string | undefined;

  beforeEach(async () => {
    previousHome = process.env.HOME;
    process.env.HOME = await mkdtemp(path.join(tmpdir(), "sf-revpin-home-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  it("opens the stage with the original prompt and task", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-revpin-worker-"));
    const store = createRunStore({ rootDir: globalStageflowHome() });
    const run = await startGated(root, store);
    await editEverything(run);

    await store.writeEnvelope(LOCAL_OWNER, run.runId, "gate", okEnvelope("gate-ok"));
    await store.ensureStageWorkspace(LOCAL_OWNER, run.runId, "after");
    await store.createStageExecution(LOCAL_OWNER, run.runId, "after");
    const opened: StageRunInput[] = [];
    vi.spyOn(PiAgentAdapter.prototype, "openStage").mockImplementation((input: StageRunInput): StageHandle => {
      opened.push(input);
      return {
        stageId: input.stageId ?? input.stage.id,
        async next() {
          return { status: "completed", result: { ok: true, envelope: okEnvelope("done") } };
        },
        deliverAnswer: vi.fn(),
        async close() {},
      };
    });

    const outcome = await runStageWorker({
      owner: LOCAL_OWNER,
      runId: run.runId,
      stageId: "after",
      rootDir: root,
      mode: "start",
      attempt: 1,
    } as Parameters<typeof runStageWorker>[0]);
    expect(outcome).toMatchObject({ ok: true });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.stage.system_prompt).toBe("ORIGINAL after prompt");
    expect(opened[0]!.task.goal).toBe("ORIGINAL goal");
  });
});
