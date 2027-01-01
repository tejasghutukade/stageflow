import { cp, realpath } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StageHandle, StagePort, StageRunResult } from "../src/agent/port.js";
import { runStageViaOpen } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { caller, memoryStores, poll, project, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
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

/** Fails the first attempt; the next one sits in a long tool call. */
const failsThenLongToolAgent = (): StagePort => {
  const long = longToolAgent();
  let opened = 0;
  const agent: StagePort = {
    openStage(input): StageHandle {
      if ((opened += 1) > 1) return long.openStage(input);
      return {
        stageId: input.stage.id,
        async next() {
          return { status: "completed", result: { ok: false, reason: "first attempt fails" } };
        },
        deliverAnswer() {},
        async close() {},
      };
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return agent;
};

/** Asks the operator, then stays running once answered. */
const asksThenRunsAgent = (): StagePort => {
  const asking = scriptedFakeAgent([
    {
      type: "wait_then_emit",
      waitRequests: [{ kind: "free_text", id: "prompt-1", message: "Module name?" }],
      envelope: okEnvelope("clarify"),
    },
  ]);
  const agent: StagePort = {
    openStage(input): StageHandle {
      const inner = asking.openStage(input);
      let answered = false;
      let release: () => void = () => undefined;
      const closed = new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        stageId: inner.stageId,
        async next() {
          const event = await inner.next();
          if (answered && event.status === "completed") await closed;
          return event;
        },
        deliverAnswer(answer) {
          answered = true;
          inner.deliverAnswer(answer);
        },
        async close(options) {
          release();
          await inner.close(options);
        },
      };
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return agent;
};

/** A Host beating every second, with one run of `linear-explicit` started. */
async function startRunWithHeartbeat(agent: StagePort) {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const catalog = await realpath(await scratch("sf-heartbeat-catalog-"));
  for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  const stores = memoryStores(await scratch("sf-heartbeat-ws-"), agents, timers);
  const host = await startHost(await project("sf-heartbeat-host-"), agents, timers, { stores, agent });
  const call = caller(host);
  expect((await call("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
  const started = await call("POST", "/api/runs", { project_root: catalog, pipeline: "pipelines/linear-explicit.pipeline.yaml", task: "tasks/sample.task.yaml" });
  expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
  const runId = String(started.body.runId);
  // Only this run: a Host left over from another test may still be beating.
  const beats = () => lines.filter((line) => line.includes("stage.heartbeat") && line.includes(runId));
  const detail = async () => (await call("GET", `/api/runs/${runId}`)).body as { status: string; stages: Array<{ stage_id: string; status: string }> };
  return { call, runId, beats, detail };
}

describe.each(["current", "next"])("stage heartbeat in the Host log (%s engine)", (engine) => {
  const env = { SF_ENGINE: engine, STAGEFLOW_STAGE_HEARTBEAT_SECONDS: "1" };

  it("logs while a tool call runs and stops once the stage is abandoned", async () => {
    await withEnv(env, async () => {
      const { call, runId, beats } = await startRunWithHeartbeat(longToolAgent());

      await poll(async () => beats().length > 0, "a heartbeat line");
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

  it("logs a stage running again after an operator retry", async () => {
    await withEnv(env, async () => {
      const { call, runId, beats, detail } = await startRunWithHeartbeat(failsThenLongToolAgent());
      await poll(async () => (await detail()).status === "failed", "the failed run");

      expect((await call("POST", `/api/runs/${runId}/stages/clarify/retry`, {})).status).toBe(202);
      await poll(async () => beats().some((line) => line.includes("bash")), "a heartbeat line after the retry");
      expect((await call("POST", `/api/runs/${runId}/stages/clarify/abandon`, {})).status).toBeLessThan(300);
    });
  }, 20_000);

  it("logs a stage running again after an operator answer", async () => {
    await withEnv(env, async () => {
      const { call, runId, beats, detail } = await startRunWithHeartbeat(asksThenRunsAgent());
      await poll(async () => (await detail()).stages[0]?.status === "waiting_for_input", "the operator prompt");

      // Let a beat already in progress finish: a parked stage gets no more.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const parked = beats().length;

      const answer = { promptId: "prompt-1", kind: "free_text", text: "payments" };
      expect((await call("POST", `/api/runs/${runId}/stages/clarify/answer`, answer)).status).toBe(202);
      await poll(async () => beats().length > parked, "a heartbeat line after the answer");
      expect((await detail()).stages[0]?.status).toBe("running");
      expect((await call("POST", `/api/runs/${runId}/stages/clarify/abandon`, {})).status).toBeLessThan(300);
    });
  }, 20_000);
});
