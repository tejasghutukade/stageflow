import { cp, realpath } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StageHandle, StagePort, StageRunResult } from "../src/agent/port.js";
import { runStageViaOpen } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { caller, memoryStores, poll, project, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

/** A stage whose model call is still running when the stage is abandoned; closing its session ends the call. */
function slowAgent() {
  const state = { opened: 0, closed: 0 };
  const agent: StagePort = {
    openStage(input): StageHandle {
      state.opened += 1;
      let finish: (result: StageRunResult) => void = () => undefined;
      const done = new Promise<StageRunResult>((resolve) => {
        finish = resolve;
      });
      // Left alone, the call would succeed after 30 s: the outcome #287 saw appended after the abandon.
      const late = setTimeout(() => finish({ ok: true, envelope: okEnvelope("too late") }), 30_000);
      return {
        stageId: input.stage.id,
        async next() {
          return { status: "completed", result: await done };
        },
        deliverAnswer() {},
        async close() {
          state.closed += 1;
          clearTimeout(late);
          finish({ ok: true, envelope: okEnvelope("closed") });
        },
      };
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return { agent, state };
}

describe("abandoning a running stage on the next engine (#287)", () => {
  it("stops the stage's session and records no outcome for it after the abandon", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const catalog = await realpath(await scratch("sf-abandon-catalog-"));
      for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
      const agents = new MemoryAgentStore();
      const timers = new MemoryTimerStore();
      const stores = memoryStores(await scratch("sf-abandon-ws-"), agents, timers);
      const { agent, state } = slowAgent();
      const host = await startHost(await project("sf-abandon-host-"), agents, timers, { stores, agent });
      const call = caller(host);
      expect((await call("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
      const started = await call("POST", "/api/runs", { project_root: catalog, pipeline: "pipelines/linear-explicit.pipeline.yaml", task: "tasks/sample.task.yaml" });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = String(started.body.runId);
      await poll(async () => state.opened > 0, "the first stage's session opens");

      const abandoned = await call("POST", `/api/runs/${runId}/stages/clarify/abandon`, {});
      expect(abandoned.status, JSON.stringify(abandoned.body)).toBeLessThan(300);
      // The session is closed at once, not left to finish its model call.
      await poll(async () => state.closed > 0, "the abandoned stage's session closes");
      await poll(async () => ["failed", "succeeded", "cancelled"].includes((await host.store.readRunMeta(LOCAL_OWNER, runId)).status), "the run ends");

      const events = (await stores.runEvents!.read(LOCAL_OWNER, runId)).map((entry) => entry.event);
      const at = events.findIndex((event) => event.type === "StageAbandoned");
      expect(at).toBeGreaterThan(-1);
      const after = events.slice(at + 1).filter(
        (event) => (event.type === "AttemptSucceeded" || event.type === "AttemptFailed") && event.stageInstanceId === "clarify",
      );
      expect(after).toEqual([]);
      expect((await host.store.readRunMeta(LOCAL_OWNER, runId)).status).toBe("failed");
    });
  });
});
