import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryA2aStore } from "../src/a2a/memoryStore.js";
import { defineA2aStoreConformance } from "../src/conformance/a2aStoreConformance.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";

defineA2aStoreConformance("sqlite", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sf-a2astore-conf-"));
  const runs = new SqliteRunStore(root, { openerMode: "migrate" });
  return {
    store: runs.a2a,
    dispose: async () => {
      await runs.close();
      await rm(root, { recursive: true, force: true });
    },
  };
});

defineA2aStoreConformance("memory", () => ({ store: new MemoryA2aStore() }));
