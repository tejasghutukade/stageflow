import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineMemoryStoreConformance } from "../src/conformance/index.js";
import { InMemoryMemoryStore, createFileMemoryStore } from "../src/kernel/index.js";

defineMemoryStoreConformance("InMemoryMemoryStore", () => ({ store: new InMemoryMemoryStore() }));

defineMemoryStoreConformance("files under $STAGEFLOW_HOME/memories", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "sf-memory-conformance-"));
  return { store: createFileMemoryStore(home), dispose: () => rm(home, { recursive: true, force: true }) };
});
