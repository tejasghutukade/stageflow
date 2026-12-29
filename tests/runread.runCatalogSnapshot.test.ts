import { describe, expect, it } from "vitest";
import { runWithOwner } from "../src/owner/context.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { readRunCatalogSnapshot } from "../src/runread/runCatalogSnapshot.js";

describe("readRunCatalogSnapshot", () => {
  it("returns inline pipeline yaml when no revision is pinned", async () => {
    const store = new MemoryRunStore();
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "inline-demo",
      taskYaml: "id: t\ngoal: g\n",
      pipelineDag: linearCompatDagSnapshot(["a"]),
      pipelineBody: JSON.stringify({
        id: "inline-demo",
        stages: [{ id: "a", system_prompt: "hello" }],
      }),
      pipelineSource: "inline",
    });

    const snapshot = await runWithOwner(LOCAL_OWNER, () =>
      readRunCatalogSnapshot(store, LOCAL_OWNER, created.runId, {
        bootCwd: process.cwd(),
      }),
    );
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;
    expect(snapshot.kind).toBe("inline");
    expect(snapshot.save_available).toBe(true);
    expect(snapshot.files).toHaveLength(1);
    expect(snapshot.files[0]?.content).toContain("inline-demo");
  });

  it("reads as not found for another owner", async () => {
    const store = new MemoryRunStore();
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "inline-demo",
      taskYaml: "id: t\ngoal: g\n",
      pipelineDag: linearCompatDagSnapshot(["a"]),
      pipelineBody: JSON.stringify({ id: "inline-demo", stages: [{ id: "a", system_prompt: "x" }] }),
      pipelineSource: "inline",
    });
    await expect(
      runWithOwner(ownerScope("other"), () =>
        readRunCatalogSnapshot(store, ownerScope("other"), created.runId, { bootCwd: process.cwd() }),
      ),
    ).rejects.toThrow(/not found/i);
  });
});