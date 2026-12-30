import { mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentProjectKey } from "../src/agents/store.js";
import { realProjectRoot } from "../src/agents/projectRoot.js";
import { CatalogDefinitionService } from "../src/catalog/definitionService.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import type { CatalogPath } from "../src/config/catalogSource.js";
import { DATASET_LIMITS } from "../src/config/loadDataset.js";
import { ownerScope } from "../src/owner/ownerScope.js";

const OWNER = ownerScope("definition-service");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "sf-def-service-"));
  roots.push(root);
  await mkdir(path.join(root, "tasks"));
  const store = new MemoryCatalogDefinitionStore();
  const service = new CatalogDefinitionService({ store, pipelineDefinitions: "store", taskDefinitions: "store" });
  const key = agentProjectKey(realProjectRoot(root));
  const file = (name: string) => path.join(root, name);
  return { root, store, service, key, file };
}

describe("CatalogDefinitionService.write", () => {
  it("stores what the write created, changed and removed, and nothing else", async () => {
    const { root, store, service, key, file } = await setup();
    await writeFile(file("tasks/a.task.yaml"), "id: a\n");
    await writeFile(file("tasks/b.task.yaml"), "id: b\n");
    await service.sync(OWNER, root);

    await service.write(OWNER, root, async () => {
      await rename(file("tasks/a.task.yaml"), file("tasks/c.task.yaml"));
      await writeFile(file("stage.yaml"), "id: unused\n");
      await writeFile(file("smoke.eval.yaml"), "id: smoke\n");
    });

    expect(await store.listFiles(OWNER, key)).toEqual(["stage.yaml", "tasks/b.task.yaml", "tasks/c.task.yaml"]);
  });

  it("is not reverted by a sync that arrives while it runs", async () => {
    const { root, store, service, key, file } = await setup();
    await writeFile(file("tasks/a.task.yaml"), "id: a\n");
    await service.sync(OWNER, root);

    let other: Promise<void> | undefined;
    await service.write(OWNER, root, async () => {
      await writeFile(file("tasks/a.task.yaml"), "id: a\ngoal: new\n");
      other = service.sync(OWNER, root);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await other;

    expect(await readFile(file("tasks/a.task.yaml"), "utf8")).toBe("id: a\ngoal: new\n");
    expect(await store.getFile(OWNER, key, "tasks/a.task.yaml" as never)).toBe("id: a\ngoal: new\n");
  });
});

describe("CatalogDefinitionService with triggers and evals in the store", () => {
  /** Counts reads and writes of file text. */
  class CountingStore extends MemoryCatalogDefinitionStore {
    readonly calls: string[] = [];
    override async getFile(...args: Parameters<MemoryCatalogDefinitionStore["getFile"]>) {
      this.calls.push(`get ${args[2]}`);
      return super.getFile(...args);
    }
    override async putFile(...args: Parameters<MemoryCatalogDefinitionStore["putFile"]>) {
      this.calls.push(`put ${args[2]}`);
      return super.putFile(...args);
    }
  }

  const DATASET = "datasets/d.dataset.jsonl";
  const MANIFEST = "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n";

  async function evalSetup(kinds: { triggerDefinitions?: "store"; evalDefinitions?: "store" }) {
    const { root, key, file } = await setup();
    for (const dir of ["triggers", "evals", "datasets", "other"]) await mkdir(file(dir));
    const store = new CountingStore();
    const service = new CatalogDefinitionService({ store, ...kinds });
    const stored = (name: string) => MemoryCatalogDefinitionStore.prototype.getFile.call(store, OWNER, key, name as CatalogPath);
    return { root, key, file, store, service, stored };
  }

  it("imports triggers, evals and the datasets the eval catalog lists, and nothing else", async () => {
    const { root, key, file, store, service } = await evalSetup({ triggerDefinitions: "store", evalDefinitions: "store" });
    await writeFile(file("stageflow.yaml"), MANIFEST);
    await writeFile(file("triggers/t.trigger.yml"), "id: t\n");
    await writeFile(
      file("evals/e.eval.yaml"),
      "version: 1\nid: e\ntype: capability\ntarget:\n  kind: stage\n  pipeline: ../pipelines/p.pipeline.yaml\n  stage: s\n" +
        "dataset: ../other/referenced.dataset.csv\ngraders:\n  - id: shape\n    type: schema\n",
    );
    await writeFile(file(DATASET), "{}\n");
    await writeFile(file("datasets/j.dataset.json"), "[]\n");
    await writeFile(file("other/referenced.dataset.csv"), "id\n");
    await writeFile(file("other/unlisted.dataset.jsonl"), "{}\n");
    for (const name of ["connections.yaml", "a.agent.yaml", "f.function.yaml", "ci.yml", "tasks/w.task.yaml"]) {
      await writeFile(file(name), "id: x\n");
    }
    await symlink(file("other/unlisted.dataset.jsonl"), file("datasets/linked.dataset.jsonl"));
    await service.sync(OWNER, root);
    expect(await store.listFiles(OWNER, key)).toEqual([
      DATASET,
      "datasets/j.dataset.json",
      "evals/e.eval.yaml",
      "other/referenced.dataset.csv",
      "stageflow.yaml",
      "triggers/t.trigger.yml",
    ]);
  });

  it("reads an unchanged dataset once, and restores one that changed or is gone", async () => {
    const { root, file, store, service } = await evalSetup({ evalDefinitions: "store" });
    await writeFile(file(DATASET), "{}\n");
    await service.sync(OWNER, root);
    store.calls.length = 0;
    await service.sync(OWNER, root);
    await service.sync(OWNER, root);
    expect(store.calls).toEqual([]);

    await writeFile(file(DATASET), "hand edit\n");
    await service.sync(OWNER, root);
    expect(await readFile(file(DATASET), "utf8")).toBe("{}\n");
    await rm(file(DATASET));
    await service.sync(OWNER, root);
    expect(await readFile(file(DATASET), "utf8")).toBe("{}\n");

    await service.write(OWNER, root, () => writeFile(file(DATASET), "new\n"));
    await service.sync(OWNER, root);
    expect(await readFile(file(DATASET), "utf8")).toBe("new\n");
  });

  it("leaves a dataset over the size limit as a file, and says so once", async () => {
    const { root, key, file, store, service } = await evalSetup({ evalDefinitions: "store" });
    await writeFile(file(DATASET), "");
    await truncate(file(DATASET), DATASET_LIMITS.maxFileBytes + 1);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await service.sync(OWNER, root);
      await service.sync(OWNER, root);
      expect(await store.listFiles(OWNER, key)).toEqual([]);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("keeps a manifest edit in a project that has no trigger yet", async () => {
    const { root, file, service, stored } = await evalSetup({ triggerDefinitions: "store" });
    await writeFile(file("stageflow.yaml"), MANIFEST);
    await service.sync(OWNER, root);
    await writeFile(file("stageflow.yaml"), `${MANIFEST}model: some/model\n`);
    await service.sync(OWNER, root);
    expect(await readFile(file("stageflow.yaml"), "utf8")).toContain("some/model");
    expect(await stored("stageflow.yaml")).toContain("some/model");
  });
});
