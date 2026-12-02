import { createMemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { describeRunEventStoreConformance } from "./helpers/runEventStoreConformance.js";

describeRunEventStoreConformance("memory", () => {
  const store = createMemoryRunEventStore();
  return { store, createRun: (owner, runId) => store.registerRun(owner, runId) };
});
