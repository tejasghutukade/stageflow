import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineCatalogDefinitionStoreConformance } from "../src/conformance/catalogDefinitionStoreConformance.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import { SqliteCatalogDefinitionStore } from "../src/runstore/sqlite/catalogDefinitionStore.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import { sqliteConnectionFromStore } from "../src/runstore/createStore.js";

defineCatalogDefinitionStoreConformance("memory", () => ({ store: new MemoryCatalogDefinitionStore() }));

defineCatalogDefinitionStoreConformance("sqlite", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-defs-conf-"));
  const runs = new SqliteRunStore(root, { openerMode: "migrate" });
  const db = sqliteConnectionFromStore(runs);
  if (db === undefined) throw new Error("sqlite run store has no connection");
  return {
    store: new SqliteCatalogDefinitionStore(db),
    dispose: async () => {
      await runs.close();
      await rm(root, { recursive: true, force: true });
    },
  };
});
