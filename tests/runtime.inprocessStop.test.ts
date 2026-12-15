import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StageHandle, StagePort } from "../src/agent/port.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { RunManager } from "../src/runtime/runManager.js";
import { OPERATOR_CANCEL_REASON } from "../src/runtime/stageRecovery.js";
import { pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";

const ABANDON_REASON = "process_interrupted: operator abandoned stage";

let root: string;
const savedHome = process.env.STAGEFLOW_HOME;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "sf-inprocess-stop-"));
  process.env.STAGEFLOW_HOME = path.join(root, "home");
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = savedHome;
  resetGlobalStageflowHomeForTests();
  await rm(root, { recursive: true, force: true });
});

/** Stages named in `hang` run until their handle is closed; the rest succeed at once. */
function closableAgent(hang: (stageId: string) => boolean) {
  const closed: string[] = [];
  const agent: StagePort = {
    openStage(input) {
      const stageId = input.stageId ?? input.stage.id;
      let release: (() => void) | undefined;
      const gate = hang(stageId)
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
      let wasClosed = false;
      const handle: StageHandle = {
        stageId,
        async next() {
          await gate;
          if (wasClosed) {
            return { status: "completed", result: { ok: false, reason: "stage handle closed" } };
          }
          return {
            status: "completed",
            result: {
              ok: true,
              envelope: { status: "success", summary: "ok", artifacts: [], payload: {} },
            },
          };
        },
        deliverAnswer() {},
        async close() {
          wasClosed = true;
          closed.push(stageId);
          release?.();
        },
      };
      return handle;
    },
    async runStage() {
      throw new Error("not used");
    },
  };
  return { agent, closed };
}

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timeout");
}

describe("stopping an in-process stage", () => {
  it("cancel closes the live stage session", async () => {
    const store = createRunStore({ rootDir: path.join(root, "store") });
    const { agent, closed } = closableAgent(() => true);
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root, executionMode: "inprocess" });
    const started = await manager.startRun({ owner: LOCAL_OWNER, task: SAMPLE_TASK, pipeline: pipelinePath("single") });
    if (!started.ok) throw new Error(JSON.stringify(started));
    await waitFor(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages.some((s) => s.status === "running"));

    expect((await manager.cancelRun(started.runId, "stop")).ok).toBe(true);

    await waitFor(async () => closed.includes("clarify"));
    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(detail.status).toBe("cancelled");
    const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "clarify");
    expect(events.find((e) => e.event === "failed")?.reason).toBe(OPERATOR_CANCEL_REASON);
  });

  it("abandon closes only that stage's session and records the abandon reason", async () => {
    const store = createRunStore({ rootDir: path.join(root, "store") });
    const { agent, closed } = closableAgent((id) => id === "improve-a" || id === "improve-b");
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root, executionMode: "inprocess" });
    const started = await manager.startRun({ owner: LOCAL_OWNER, task: SAMPLE_TASK, pipeline: pipelinePath("parallel-track-fanout") });
    if (!started.ok) throw new Error(JSON.stringify(started));
    const runId = started.runId;
    const status = async (id: string) =>
      (await store.readRun(LOCAL_OWNER, runId)).stages.find((s) => s.stage_id === id)?.status;
    await waitFor(async () => (await status("improve-a")) === "running" && (await status("improve-b")) === "running");

    expect((await manager.abandonStage(runId, "improve-a")).ok).toBe(true);

    expect(closed).toContain("improve-a");
    expect(closed).not.toContain("improve-b");
    await waitFor(async () => (await status("improve-a")) === "failed");
    const events = await store.listStageEvents(LOCAL_OWNER, runId, "improve-a");
    expect(events.filter((e) => e.event === "failed").every((e) => e.reason === ABANDON_REASON)).toBe(true);
    expect(await status("improve-b")).toBe("running");

    await manager.cancelRun(runId, "cleanup");
  });

  it("cancel while a stage waits for an operator answer ends the run and the session", async () => {
    const store = createRunStore({ rootDir: path.join(root, "store") });
    let closed = 0;
    let release: (() => void) | undefined;
    const agent: StagePort = {
      openStage(input) {
        let asked = false;
        return {
          stageId: input.stage.id,
          async next() {
            if (!asked) {
              asked = true;
              return {
                status: "waiting_for_input",
                request: { kind: "free_text", id: "p1", message: "name?" },
              };
            }
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return { status: "completed", result: { ok: false, reason: "stage handle closed" } };
          },
          deliverAnswer() {},
          async close() {
            closed += 1;
            release?.();
          },
        };
      },
      async runStage() {
        throw new Error("not used");
      },
    };
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root, executionMode: "inprocess" });
    const started = await manager.startRun({ owner: LOCAL_OWNER, task: SAMPLE_TASK, pipeline: pipelinePath("single") });
    if (!started.ok) throw new Error(JSON.stringify(started));
    await waitFor(async () => manager.getHitlController().hasLiveWait(started.runId, "clarify"));

    expect((await manager.cancelRun(started.runId, "stop")).ok).toBe(true);

    expect(manager.getHitlController().hasLiveWait(started.runId, "clarify")).toBe(false);
    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(detail.status).toBe("cancelled");
    expect(detail.stages.find((s) => s.stage_id === "clarify")?.status).toBe("failed");
    await waitFor(async () => closed > 0);
  });
});
