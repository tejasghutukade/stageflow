import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StageRunInput } from "../src/agent/port.js";
import { triggerStoreId } from "../src/config/triggerCatalog.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { publishChannel } from "../src/runtime/publishChannel.js";
import { resolvePipelineRevision } from "../src/runtime/pinCatalogRevision.js";
import { RunManager } from "../src/runtime/runManager.js";
import { fireTrigger } from "../src/runtime/triggerRunner.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { waitFor } from "./helpers/waitFor.js";

const MODEL = "anthropic/claude-sonnet-4-5";
const PIPELINE = path.join("pipelines", "hello.pipeline.yaml");

function pipelineYaml(prompt: string): string {
  return [
    "id: hello",
    "stages:",
    "  - id: work",
    "    entry: true",
    `    system_prompt: ${prompt}`,
    `    model: ${MODEL}`,
    "    io:",
    "      input:",
    "        schema:",
    "          type: object",
    "      output:",
    "        schema:",
    "          type: object",
    "",
  ].join("\n");
}

function recordingAgent() {
  const prompts: string[] = [];
  const agent = {
    openStage(input: StageRunInput) {
      prompts.push(input.stage.system_prompt);
      return scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("done") }]).openStage(input);
    },
    async runStage(input: StageRunInput) {
      const handle = agent.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") return { ok: false as const, reason: "wait" };
      return event.result;
    },
  };
  return { prompts, agent };
}

async function seed(root: string, trigger: string): Promise<void> {
  for (const dir of ["pipelines", "tasks", "triggers"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n",
  );
  await writeFile(path.join(root, PIPELINE), pipelineYaml("FIRST prompt"));
  await writeFile(path.join(root, "tasks", "t.task.yaml"), "id: t\ngoal: Say hello\n");
  await writeFile(
    path.join(root, "triggers", "hello.trigger.yaml"),
    `id: hello\npipeline: hello\ntask: t\nkind: manual\nenabled: true\n${trigger}`,
  );
}

describe("triggers on a revision or channel", () => {
  let root: string;
  let cleanup: () => Promise<void>;
  let store: ReturnType<typeof createRunStore>;
  let wireRoot: string;

  beforeEach(async () => {
    ({ root, cleanup } = await initTempGitRepo());
    clearFindProjectRootCacheForTests();
    store = createRunStore({ rootDir: await mkdtemp(path.join(tmpdir(), "sf-channel-store-")) });
    wireRoot = await store.ensureProject(LOCAL_OWNER, root);
  });

  afterEach(async () => {
    clearFindProjectRootCacheForTests();
    await cleanup();
  });

  async function fire(manager: RunManager) {
    const result = await fireTrigger("hello", store, manager, { owner: LOCAL_OWNER, cwd: root, project_root: wireRoot });
    if (result.ok) await result.done;
    return result;
  }

  it("keeps running the published revision after the pipeline file changes", async () => {
    await seed(root, "channel: stable\n");
    const published = await publishChannel(
      { store },
      { owner: LOCAL_OWNER, target: { kind: "pipeline", projectRoot: root, pipelineFile: PIPELINE }, channel: "stable" },
    );
    expect(published).toMatchObject({ ok: true, channel: "stable", compiled: true });
    if (!published.ok) return;

    await writeFile(path.join(root, PIPELINE), pipelineYaml("SECOND prompt"));
    const { prompts, agent } = recordingAgent();
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const result = await fire(manager);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(prompts).toEqual(["FIRST prompt"]);
    const run = await store.readRun(LOCAL_OWNER, result.runId);
    expect(run.catalog_revision).toBe(published.revision);
    expect(run.pipeline_path).toBe(path.join(await store.ensureProject(LOCAL_OWNER, root), PIPELINE));
    await waitFor(async () => manager.getActiveCount() === 0);
  });

  it("follows the pipeline file when the trigger names no channel", async () => {
    await seed(root, "");
    await publishChannel(
      { store },
      { owner: LOCAL_OWNER, target: { kind: "pipeline", projectRoot: root, pipelineFile: PIPELINE }, channel: "stable" },
    );
    await writeFile(path.join(root, PIPELINE), pipelineYaml("SECOND prompt"));
    const { prompts, agent } = recordingAgent();
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const result = await fire(manager);
    expect(result.ok).toBe(true);
    expect(prompts).toEqual(["SECOND prompt"]);
    await waitFor(async () => manager.getActiveCount() === 0);
  });

  it("runs a revision named by hash", async () => {
    await seed(root, "");
    const published = await publishChannel(
      { store },
      { owner: LOCAL_OWNER, target: { kind: "pipeline", projectRoot: root, pipelineFile: PIPELINE }, channel: "stable" },
    );
    if (!published.ok) throw new Error(published.message);
    await writeFile(
      path.join(root, "triggers", "hello.trigger.yaml"),
      `id: hello\npipeline: hello\ntask: t\nkind: manual\nenabled: true\nrevision: "${String(published.revision)}"\n`,
    );
    await writeFile(path.join(root, PIPELINE), pipelineYaml("SECOND prompt"));
    const { prompts, agent } = recordingAgent();
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const result = await fire(manager);
    expect(result.ok).toBe(true);
    expect(prompts).toEqual(["FIRST prompt"]);
    await waitFor(async () => manager.getActiveCount() === 0);
  });

  it("records a failed fire for an unknown hash and starts no run", async () => {
    await seed(root, `revision: "sha256:${"0".repeat(64)}"\n`);
    const { prompts, agent } = recordingAgent();
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const result = await fire(manager);
    expect(result).toMatchObject({ ok: false, code: "trigger.revision_not_found", status: 404 });
    expect(prompts).toEqual([]);

    const fires = await store.listTriggerFires(LOCAL_OWNER, triggerStoreId(wireRoot, "hello"), 20);
    expect(fires).toEqual([
      expect.objectContaining({ run_id: null, error_code: "trigger.revision_not_found" }),
    ]);
    expect((await store.getTrigger(LOCAL_OWNER, triggerStoreId(wireRoot, "hello")))?.last_run_id).toBeUndefined();
  });

  it("records a failed fire for a channel that was never published", async () => {
    await seed(root, "channel: stable\n");
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent: recordingAgent().agent, store, cwd: root });
    const result = await fire(manager);
    expect(result).toMatchObject({ ok: false, code: "trigger.revision_not_found" });
  });

  it("treats the latest channel as following the files", async () => {
    await seed(root, "channel: latest\n");
    const { prompts, agent } = recordingAgent();
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const result = await fire(manager);
    expect(result.ok).toBe(true);
    expect(prompts).toEqual(["FIRST prompt"]);
    await waitFor(async () => manager.getActiveCount() === 0);
  });
});

describe("pipeline channels per project", () => {
  it("keeps two projects' channels apart when they share a pipeline path", async () => {
    const store = createRunStore({ rootDir: await mkdtemp(path.join(tmpdir(), "sf-channel-proj-store-")) });
    const roots: string[] = [];
    for (const prompt of ["A prompt", "B prompt"]) {
      const root = await mkdtemp(path.join(tmpdir(), "sf-channel-proj-"));
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await writeFile(path.join(root, PIPELINE), pipelineYaml(prompt));
      roots.push(root);
    }
    const published = [];
    for (const root of roots) {
      const result = await publishChannel(
        { store },
        { owner: LOCAL_OWNER, target: { kind: "pipeline", projectRoot: root, pipelineFile: PIPELINE }, channel: "stable" },
      );
      if (!result.ok) throw new Error(result.message);
      published.push(result.revision);
    }
    expect(published[0]).not.toBe(published[1]);
    for (const [index, root] of roots.entries()) {
      const resolved = await resolvePipelineRevision({
        store,
        owner: LOCAL_OWNER,
        projectRoot: root,
        pipelineFile: path.join(root, PIPELINE),
        ref: { channel: "stable" },
      });
      expect(resolved.ok && resolved.revision.hash).toBe(published[index]);
    }
  });
});
