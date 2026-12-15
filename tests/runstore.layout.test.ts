import { describe, expect, it } from "vitest";
import { mkdtemp, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRunStore } from "../src/runstore/createStore.js";
import { attemptAgentDir } from "../src/runstore/workspaceLayout.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

describe("runstore layout", () => {
  it("creating a run yields workspace and persisted meta/task", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-run-"));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t1\ngoal: demo\n",
    });

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.pipeline_id).toBe("docs-only");
    expect(meta.checkout_root).toBeUndefined();
    expect(await store.readTaskYaml(LOCAL_OWNER, run.runId)).toContain("goal: demo");
  });

  it("stamps checkout_root on meta when createRun receives checkoutRoot", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-run-"));
    const checkout = await mkdtemp(path.join(tmpdir(), "sf-checkout-"));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t1\ngoal: demo\n",
      checkoutRoot: checkout,
    });

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.checkout_root).toBe(checkout);
  });

  it("failed run still leaves attempt workspace intact", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-run-"));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t1\ngoal: demo\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "failed",
      reason: "missing emit",
    });
    const events = await store.listStageEvents(LOCAL_OWNER, run.runId, "clarify");
    expect(events.some((e) => e.event === "failed")).toBe(true);
    await access(attemptAgentDir(run.workspaceDir, "clarify", 1));
  });
});
