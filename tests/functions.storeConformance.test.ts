import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineFunctionStoreConformance } from "../src/conformance/functionStoreConformance.js";
import { MemoryFunctionStore } from "../src/functions/memoryStore.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";

defineFunctionStoreConformance("sqlite", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sf-fnstore-conf-"));
  const runs = new SqliteRunStore(root, { openerMode: "migrate" });
  return {
    store: runs.functions,
    dispose: async () => {
      await runs.close();
      await rm(root, { recursive: true, force: true });
    },
  };
});

defineFunctionStoreConformance("memory", () => ({ store: new MemoryFunctionStore() }));
