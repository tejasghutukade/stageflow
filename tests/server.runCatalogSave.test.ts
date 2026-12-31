import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OwnerRoots } from "../src/agents/ownerRoots.js";
import { loadPipeline, loadPipelineFromObject } from "../src/config/loadPipeline.js";
import { scanCatalogPaths } from "../src/config/scanCatalogPaths.js";
import { loadStageflowManifestOutcome } from "../src/config/loadStageflowManifest.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { readRunCatalogSnapshot } from "../src/runread/runCatalogSnapshot.js";
import { saveRunCatalog } from "../src/runread/saveRunCatalog.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const OBJECT = { schema: { type: "object" } };
const INLINE = {
  id: "inline-demo",
  stages: [{ id: "work", entry: true, system_prompt: "do the work", model: "anthropic/claude-sonnet-4-5", io: { input: OBJECT, output: OBJECT } }],
};
const TASK = "id: demo-task\ngoal: g\n";

async function setup(options: { taskId?: string; revision?: boolean } = {}) {
  const home = globalStageflowHome();
  await mkdir(path.join(home, "p"), { recursive: true });
  const project = await mkdtemp(path.join(home, "p", "proj-"));
  await writeFile(path.join(project, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: ['existing']\n  tasks: ['existing']\n");
  const store = createRunStore({ rootDir: home, openerMode: "migrate" });
  await store.ensureProject(LOCAL_OWNER, project);
  const { runId } = await store.createRun({
    owner: LOCAL_OWNER,
    pipelineId: INLINE.id,
    taskId: options.taskId ?? "demo-task",
    taskYaml: TASK,
    projectRoot: project,
    pipelineDag: linearCompatDagSnapshot(["work"]),
    pipelineBody: JSON.stringify(INLINE),
    pipelineSource: "inline",
  });
  const save = (body: Parameters<typeof saveRunCatalog>[3] = {}) =>
    saveRunCatalog(store, LOCAL_OWNER, runId, body, { bootCwd: project });
  const snapshot = () => readRunCatalogSnapshot(store, LOCAL_OWNER, runId, { bootCwd: project });
  return { project, store, runId, save, snapshot };
}

const exists = (file: string) => stat(file).then(() => true, () => false);

describe("save an inline run to the catalog", () => {
  it("writes files that load like the run and are listed, then reports them unchanged", () =>
    withIsolatedHome(async () => {
      const { project, save, snapshot } = await setup();
      const before = await snapshot();
      expect(before.ok && before.files[0]?.disk_status).toBe("missing");

      const result = await save();
      expect(result).toMatchObject({
        ok: true,
        pipeline_path: "pipelines/inline-demo.pipeline.yaml",
        task_path: "tasks/demo-task.task.yaml",
        warnings: [],
      });

      const saved = await loadPipeline(path.join(project, "pipelines/inline-demo.pipeline.yaml"), { cwd: project });
      const ran = await loadPipelineFromObject(INLINE, { projectRoot: project });
      expect(saved.stages).toEqual(ran.stages);
      expect(saved.dag).toEqual(ran.dag);
      expect(await readFile(path.join(project, "tasks/demo-task.task.yaml"), "utf8")).toBe(TASK);

      const manifest = await loadStageflowManifestOutcome(project);
      if (!manifest.ok) throw new Error("manifest");
      expect((await scanCatalogPaths(manifest.value, "pipeline")).join()).toContain("inline-demo.pipeline.yaml");
      expect((await scanCatalogPaths(manifest.value, "task")).join()).toContain("demo-task.task.yaml");

      const after = await snapshot();
      expect(after.ok && after.files[0]?.disk_status).toBe("unchanged");
    }));

  it("saves to the chosen path when the run records a revision", () =>
    withIsolatedHome(async () => {
      const { project, store, runId } = await setup();
      const meta = await store.readRunMeta(LOCAL_OWNER, runId);
      const pinned = {
        ...store,
        readRunMeta: async () => ({ ...meta, catalog_revision: "rev" }),
        readTaskYaml: async () => TASK,
        listRegisteredProjects: async () => [project],
        revisions: {
          getPipelineRevision: async () => ({
            revision: { key: { entry: "_inline.pipeline.yaml" } },
            sources: { "_inline.pipeline.yaml": "{}", "functions/a.function.js": "export default 1;\n" },
          }),
        },
      } as unknown as typeof store;
      await mkdir(path.join(project, "functions"));
      await writeFile(path.join(project, "functions/a.function.js"), "export default 1;\n");

      const snapshot = await readRunCatalogSnapshot(pinned, LOCAL_OWNER, runId, { bootCwd: project });
      if (!snapshot.ok) throw new Error(snapshot.error);
      expect(snapshot.kind).toBe("inline");
      expect(snapshot.files.map((f) => [f.path, f.disk_status])).toEqual([
        ["functions/a.function.js", "unchanged"],
        ["pipelines/inline-demo.pipeline.yaml", "missing"],
      ]);

      const result = await saveRunCatalog(pinned, LOCAL_OWNER, runId, { pipeline_path: "mine/x.pipeline.yaml" }, { bootCwd: project });
      expect(result).toMatchObject({ ok: true, pipeline_path: "mine/x.pipeline.yaml" });
      expect(await exists(path.join(project, "mine/x.pipeline.yaml"))).toBe(true);
      expect(await exists(path.join(project, "_inline.pipeline.yaml"))).toBe(false);
    }));

  it("picks the folders itself and reports a taken name as a name when the Host picks files", () =>
    withIsolatedHome(async () => {
      const { project, store, save } = await setup();
      new OwnerRoots({ hostOwner: LOCAL_OWNER, cwd: project, store, hostPlacesFiles: true });
      expect(await save()).toMatchObject({
        ok: true,
        pipeline_path: "existing/inline-demo.pipeline.yaml",
        task_path: "existing/demo-task.task.yaml",
      });
      expect(await save()).toMatchObject({ ok: false, status: 409, error: 'Pipeline name "inline-demo" is already in use' });

      await rm(path.join(project, "existing/inline-demo.pipeline.yaml"));
      expect(await save()).toMatchObject({ ok: false, status: 409, error: 'Task name "demo-task" is already in use' });
      expect(await exists(path.join(project, "existing/inline-demo.pipeline.yaml"))).toBe(false);
    }));

  it("never overwrites, and leaves nothing behind when the task cannot be written", () =>
    withIsolatedHome(async () => {
      const { project, save } = await setup();
      await mkdir(path.join(project, "tasks"));
      await writeFile(path.join(project, "tasks/demo-task.task.yaml"), "keep me\n");
      expect(await save()).toMatchObject({ ok: false, status: 409, code: "catalog_file_exists" });
      expect(await readFile(path.join(project, "tasks/demo-task.task.yaml"), "utf8")).toBe("keep me\n");
      expect(await exists(path.join(project, "pipelines"))).toBe(false);

      await writeFile(path.join(project, "blocker"), "a file, not a folder\n");
      const failed = await save({ task_path: "blocker/t.task.yaml" });
      expect(failed).toMatchObject({ ok: false, code: "run_save_catalog_write_failed" });
      expect(JSON.stringify(failed)).not.toContain(project);
      expect(await exists(path.join(project, "pipelines"))).toBe(false);
    }));

  it("refuses paths that leave the root, directly or through a symlink", () =>
    withIsolatedHome(async () => {
      const { project, save } = await setup();
      const outside = await mkdtemp(path.join(globalStageflowHome(), "outside-"));
      await symlink(outside, path.join(project, "link"));
      for (const pipeline_path of ["/tmp/a.pipeline.yaml", "../a.pipeline.yaml", "a.yaml", "link/a.pipeline.yaml"]) {
        expect(await save({ pipeline_path })).toMatchObject({ ok: false, status: 400 });
      }
      expect(await exists(path.join(outside, "a.pipeline.yaml"))).toBe(false);
      expect(await exists(path.join(project, "tasks"))).toBe(false);
    }));

  it("is not found for another owner, who cannot save it", () =>
    withIsolatedHome(async () => {
      const { project, store, runId } = await setup();
      await expect(
        saveRunCatalog(store, ownerScope("other"), runId, {}, { bootCwd: project }),
      ).rejects.toThrow(/not found/i);
      expect(await exists(path.join(project, "pipelines"))).toBe(false);
    }));
});
