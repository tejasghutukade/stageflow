import { describe, expect, it } from "vitest";
import { createMemoryRunEventStore, MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { defineRunEventStoreConformance, started } from "../src/conformance/runEventStoreConformance.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";

defineRunEventStoreConformance("memory", () => {
  const store = createMemoryRunEventStore();
  return { store, createRun: (owner, runId) => store.registerRun(owner, runId) };
});

defineRunEventStoreConformance("memory paired with MemoryRunStore", () => {
  const runs = new MemoryRunStore();
  const store = new MemoryRunEventStore({ runs });
  return {
    store,
    createRun: async (owner, runId) => {
      await runs.createRun({ runId, pipelineId: "p", taskYaml: "id: t\n", owner });
    },
  };
});

describe("MemoryRunEventStore paired with a run store", () => {
  it("knows a run once the run store holds it, and keeps its owner", async () => {
    const runs = new MemoryRunStore();
    const events = new MemoryRunEventStore({ runs });
    await expect(events.read(LOCAL_OWNER, "r1")).rejects.toMatchObject({ code: "EVENT_RUN_NOT_FOUND" });
    await runs.createRun({ runId: "r1", pipelineId: "p", taskYaml: "id: t\n", owner: LOCAL_OWNER });
    expect(await events.append(LOCAL_OWNER, "r1", 0, [started()])).toEqual({ lastSeq: 1 });
    await expect(events.read(ownerScope("other"), "r1")).rejects.toMatchObject({ code: "EVENT_RUN_NOT_FOUND" });
    await runs.deleteRun(LOCAL_OWNER, "r1");
    await expect(events.read(LOCAL_OWNER, "r1")).rejects.toMatchObject({ code: "EVENT_RUN_NOT_FOUND" });
  });
});
