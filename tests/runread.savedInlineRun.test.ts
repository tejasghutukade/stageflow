import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { agentProjectKey } from "../src/agents/store.js";
import { realProjectRoot } from "../src/agents/projectRoot.js";
import { CatalogDefinitionService } from "../src/catalog/definitionService.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { readRunCatalogSnapshot } from "../src/runread/runCatalogSnapshot.js";
import { saveRunCatalog } from "../src/runread/saveRunCatalog.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { RunManager } from "../src/runtime/runManager.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { withIsolatedHome } from "./helpers/projectContext.js";
import { waitFor } from "./helpers/waitFor.js";

const IO = { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } };

describe("a real inline run", () => {
  it.each(["files", "store"] as const)("is viewed, saved and run again with %s definitions", async (source) => {
    const definitions = new MemoryCatalogDefinitionStore();
    const catalogDefinitions = new CatalogDefinitionService({
      store: definitions,
      pipelineDefinitions: source,
      taskDefinitions: source,
    });
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      await mkdir(home, { recursive: true });
      const project = await mkdtemp(path.join(home, "proj-"));
      await writeFile(path.join(project, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: []\n  tasks: []\n");
      const store = createRunStore({ rootDir: home, openerMode: "migrate" });
      await store.ensureProject(LOCAL_OWNER, project);

      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        store,
        cwd: project,
        agent: {
          openStage: (input) => scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("ok") }]).openStage(input),
          runStage: (input) => scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("ok") }]).runStage(input),
        },
      });
      const start = async (request: Record<string, unknown>) => {
        const started = await manager.startRun({
          owner: LOCAL_OWNER,
          ...request,
        } as unknown as Parameters<RunManager["startRun"]>[0]);
        if (!started.ok) throw new Error(started.reason);
        await waitFor(async () => (await store.readRun(LOCAL_OWNER, started.runId)).status === "succeeded");
        return started.runId;
      };

      const runId = await start({
        task: { id: "t", goal: "g" },
        pipeline: {
          id: "one-off",
          stages: [{ id: "work", entry: true, system_prompt: "work", model: "anthropic/claude-sonnet-4-5", io: IO }],
        },
      });
      expect((await store.readRunMeta(LOCAL_OWNER, runId)).catalog_revision).toMatch(/^sha256:/);

      const snapshot = await readRunCatalogSnapshot(store, LOCAL_OWNER, runId, { bootCwd: project });
      if (!snapshot.ok) throw new Error(snapshot.error);
      expect(snapshot.kind).toBe("inline");
      expect(snapshot.save_available).toBe(true);
      expect(snapshot.files.map((file) => file.path)).toContain("pipelines/one-off.pipeline.yaml");
      expect(snapshot.files.map((file) => file.path)).not.toContain("_inline.pipeline.yaml");

      const saved = await saveRunCatalog(store, LOCAL_OWNER, runId, {}, { bootCwd: project, catalogDefinitions });
      if (!saved.ok) throw new Error(saved.error);
      const stored = await definitions.listFiles(LOCAL_OWNER, agentProjectKey(realProjectRoot(project)));
      for (const file of [saved.pipeline_path, saved.task_path]) {
        expect(stored.includes(file as never)).toBe(source === "store");
      }
      await start({ pipeline: saved.pipeline_path, task: saved.task_path });
    });
  });
});
