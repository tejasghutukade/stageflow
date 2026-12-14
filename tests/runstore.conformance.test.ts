import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineRunStoreConformance } from "../src/conformance/runStoreConformance.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";

defineRunStoreConformance("sqlite", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sf-runstore-conf-"));
  const store = new SqliteRunStore(root, { openerMode: "migrate" });
  return {
    store,
    dispose: async () => {
      await store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
});

defineRunStoreConformance("memory", () => ({ store: new MemoryRunStore() }));
