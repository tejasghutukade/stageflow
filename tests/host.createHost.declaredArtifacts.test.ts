import { cp, mkdir, realpath, writeFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { runtimeStageId, type StagePort } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { attemptArtifactsDir } from "../src/runstore/workspaceLayout.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { caller, memoryStores, poll, project, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

/** A stage agent that writes `report.md` into its attempt's artifacts and declares it in a success envelope. */
function reportingAgent(): StagePort {
  const fake = scriptedFakeAgent(
    Array.from({ length: 4 }, () => ({ type: "emit" as const, envelope: okEnvelope("clarify", { artifacts: ["report.md"] }) })),
  );
  return {
    openStage(input) {
      const dir = attemptArtifactsDir(input.roots.runWorkspaceDir, runtimeStageId(input), input.roots.attempt ?? 1);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "report.md"), "# Report\n\nAll checks passed.\n");
      return fake.openStage(input);
    },
    runStage(input) {
      return fake.runStage(input);
    },
  };
}

describe("declared deliverables on a Host with an injected run store (#283)", () => {
  it("indexes the artifacts a success envelope declares, as on SQLite", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const catalog = await realpath(await scratch("sf-declared-catalog-"));
      for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
      await mkdir(path.join(catalog, "agents"), { recursive: true });
      const agents = new MemoryAgentStore();
      const timers = new MemoryTimerStore();
      const artifacts = new MemoryArtifactStore();
      const stores = { ...memoryStores(await scratch("sf-declared-ws-"), agents, timers), artifacts };
      const host = await startHost(await project("sf-declared-host-"), agents, timers, { stores, agent: reportingAgent() });
      const call = caller(host);
      expect((await call("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
      const started = await call("POST", "/api/runs", { project_root: catalog, pipeline: "pipelines/single.pipeline.yaml", task: "tasks/sample.task.yaml" });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = String(started.body.runId);
      await poll(async () => (await host.store.readRun(LOCAL_OWNER, runId)).status === "succeeded", "the run succeeds");

      const listed = await call("GET", "/api/artifacts?limit=50");
      expect(listed.status).toBe(200);
      const rows = (listed.body.artifacts ?? listed.body.items ?? []) as Array<{ origin?: string; title?: string; run_id?: string }>;
      const indexed = rows.filter((row) => row.origin === "indexed");
      expect(indexed.map((row) => row.title)).toEqual(["report.md"]);
      void writeFile;
    });
  });
});
