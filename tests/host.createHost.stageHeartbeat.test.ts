import { cp, realpath } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StageHandle, StagePort, StageRunResult } from "../src/agent/port.js";
import { runStageViaOpen } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { caller, memoryStores, poll, project, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(async () => {
  await runCleanups();
  vi.restoreAllMocks();
});

/** A stage inside one long tool call until its session is closed. */
const longToolAgent = (): StagePort => {
  const agent: StagePort = {
    openStage(input): StageHandle {
      let finish: (result: StageRunResult) => void = () => undefined;
      const done = new Promise<StageRunResult>((resolve) => {
        finish = resolve;
      });
      input.onActivity?.({ event: "tool_start", toolName: "bash", toolCallId: "t1", argsPreview: "ARGS-MARKER" });
      return {
        stageId: input.stage.id,
        async next() {
          return { status: "completed", result: await done };
        },
        deliverAnswer() {},
        async close() {
          finish({ ok: true, envelope: okEnvelope("closed") });
        },
      };
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return agent;
};

describe.each(["current", "next"])("stage heartbeat in the Host log (%s engine)", (engine) => {
  it("logs while a tool call runs and stops once the stage is abandoned", async () => {
    await withEnv({ SF_ENGINE: engine, STAGEFLOW_STAGE_HEARTBEAT_SECONDS: "1" }, async () => {
      const lines: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      const beats = () => lines.filter((line) => line.includes("stage.heartbeat"));

      const catalog = await realpath(await scratch("sf-heartbeat-catalog-"));
      for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
      const agents = new MemoryAgentStore();
      const timers = new MemoryTimerStore();
      const stores = memoryStores(await scratch("sf-heartbeat-ws-"), agents, timers);
      const host = await startHost(await project("sf-heartbeat-host-"), agents, timers, { stores, agent: longToolAgent() });
      const call = caller(host);
      expect((await call("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
      const started = await call("POST", "/api/runs", { project_root: catalog, pipeline: "pipelines/linear-explicit.pipeline.yaml", task: "tasks/sample.task.yaml" });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = String(started.body.runId);

      await poll(async () => beats().length > 0, "a heartbeat line");
      expect(beats()[0]).toContain(runId);
      expect(beats()[0]).toContain("clarify");
      expect(beats()[0]).toContain("bash");
      expect(beats().join("")).not.toContain("ARGS-MARKER");

      expect((await call("POST", `/api/runs/${runId}/stages/clarify/abandon`, {})).status).toBeLessThan(300);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const after = beats().length;
      await new Promise((resolve) => setTimeout(resolve, 2_300));
      expect(beats().length).toBe(after);
    });
  }, 20_000);
});
