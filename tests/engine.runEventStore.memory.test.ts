import { createMemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { defineRunEventStoreConformance } from "../src/conformance/runEventStoreConformance.js";

defineRunEventStoreConformance("memory", () => {
  const store = createMemoryRunEventStore();
  return { store, createRun: (owner, runId) => store.registerRun(owner, runId) };
});
