import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compilePipelineRevision } from "../src/catalog/revision.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import { createStoreCatalogSource } from "../src/catalog/storeCatalogSource.js";
import { catalogPath } from "../src/config/catalogSource.js";
import { createFileCatalogSource } from "../src/config/fileCatalogSource.js";
import { agentProjectKey } from "../src/agents/store.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

describe("pipeline revision hash from files or the catalog store", () => {
  it("is the same when the store holds the same file text", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-hash-"));
    await mkdir(path.join(root, "pipelines"), { recursive: true });
    const pipeline = "id: p\nstages:\n  - id: s\n    uses: s.yaml\n";
    const stage = "id: s\nsystem_prompt: Say hello.\nmodel: fake/x\nio:\n  input:\n    schema:\n      type: object\n  output:\n    schema:\n      type: object\n";
    await writeFile(path.join(root, "pipelines", "p.pipeline.yaml"), pipeline);
    await writeFile(path.join(root, "pipelines", "s.yaml"), stage);

    const fromFiles = await compilePipelineRevision(
      createFileCatalogSource(root),
      catalogPath("pipelines/p.pipeline.yaml"),
    );
    expect(fromFiles.ok, JSON.stringify(fromFiles)).toBe(true);
    if (!fromFiles.ok) return;

    const store = new MemoryCatalogDefinitionStore();
    const projectKey = agentProjectKey(root);
    await store.putFile(LOCAL_OWNER, projectKey, catalogPath("pipelines/p.pipeline.yaml"), pipeline);
    await store.putFile(LOCAL_OWNER, projectKey, catalogPath("pipelines/s.yaml"), stage);
    const fromStore = await compilePipelineRevision(
      createStoreCatalogSource(store, LOCAL_OWNER, projectKey),
      catalogPath("pipelines/p.pipeline.yaml"),
    );
    expect(fromStore.ok, JSON.stringify(fromStore)).toBe(true);
    if (!fromStore.ok) return;
    expect(fromStore.value.revision.hash).toBe(fromFiles.value.revision.hash);
  });
});
