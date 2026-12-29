import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentProjectKey } from "../src/agents/store.js";
import { realProjectRoot } from "../src/agents/projectRoot.js";
import { CatalogDefinitionService } from "../src/catalog/definitionService.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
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
