import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineEvalStoreConformance } from "../src/conformance/evalStoreConformance.js";
import { MemoryEvalStore } from "../src/evals/memoryStore.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";

defineEvalStoreConformance("sqlite", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sf-evalstore-conf-"));
  const runs = new SqliteRunStore(root, { openerMode: "migrate" });
  return {
    store: runs.evals,
    dispose: async () => {
      await runs.close();
      await rm(root, { recursive: true, force: true });
    },
  };
});

defineEvalStoreConformance("memory", () => ({ store: new MemoryEvalStore() }));
