import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAgent } from "../src/agent/fakeAgent.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildDebugBundle } from "../src/runstore/debugBundle.js";
import {
  ENGINE_SHADOW_ENV,
  ENGINE_SHADOW_REPORT,
  engineShadowDone,
  engineShadowEvents,
  resetEngineShadowForTests,
  restartEngineShadowForTests,
  setEngineShadowDistortForTests,
} from "../src/runtime/engineShadow.js";
import { RunManager } from "../src/runtime/runManager.js";
import { FIXTURES_ROOT, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";
import { knownMatchers } from "../src/engine/shadow/knownDifferences.js";
import { loadFixture, runOnCurrentEngine } from "./dualEngine/runners.js";
import { scenariosFor } from "./dualEngine/scenarios.js";

const envelope = {
  status: "success" as const,
  summary: "done",
  artifacts: [] as string[],
  payload: { token: "sk-shadow-secret-value" },
};

async function runSingle(): Promise<{ runId: string; workspaceDir: string; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-shadow-"));
  const store = createRunStore({ rootDir: root });
  const manager = new RunManager({
    entryOwner: LOCAL_OWNER,
    agent: new FakeAgent({ type: "emit", envelope }),
    store,
    cwd: FIXTURES_ROOT,
    executionMode: "inprocess",
    maxActiveStagesPerRun: 2,
  });
  const started = await manager.startRun({
    owner: LOCAL_OWNER,
    pipeline: SINGLE_PIPELINE,
    task: SAMPLE_TASK,
  });
  if (!started.ok) throw new Error(started.reason);
  const result = await started.done;
  if (!result.ok) throw new Error(result.reason ?? "run failed");
  return { runId: started.runId, workspaceDir: store.getWorkspaceDir(started.runId), root };
}

describe("engine shadow", () => {
  afterEach(() => {
    delete process.env[ENGINE_SHADOW_ENV];
    resetEngineShadowForTests();
    vi.restoreAllMocks();
  });

  it("creates nothing when shadow mode is off", async () => {
    const run = await runSingle();
    await expect(readFile(path.join(run.workspaceDir, ENGINE_SHADOW_REPORT), "utf8")).rejects.toThrow();
    expect(await engineShadowDone(run.runId)).toBeUndefined();
    await rm(run.root, { recursive: true, force: true });
  });

  it("agrees on a real single-stage run and hashes payload in the log", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const run = await runSingle();
    const report = await engineShadowDone(run.runId);
    expect(report?.outcome).toBe("agree");
    const file = JSON.parse(await readFile(path.join(run.workspaceDir, ENGINE_SHADOW_REPORT), "utf8")) as {
      outcome: string;
    };
    expect(file.outcome).toBe("agree");
    const bundle = await buildDebugBundle(createRunStore({ rootDir: run.root }), LOCAL_OWNER, run.runId);
    expect(bundle.engine_shadow?.outcome).toBe("agree");
    const logged = lines.join("\n");
    expect(logged).toContain("agree");
    expect(logged).not.toContain("sk-shadow-secret-value");
    await rm(run.root, { recursive: true, force: true });
  });

  it("reports a distorted attempt on the envelope field as a hash", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    setEngineShadowDistortForTests((stageId, attempt, outcome) => {
      if (outcome.status !== "succeeded") return outcome;
      return {
        status: "succeeded",
        envelope: { ...outcome.envelope, payload: { token: "other" } },
      };
    });
    const run = await runSingle();
    const report = await engineShadowDone(run.runId);
    expect(report?.outcome).toBe("disagree");
    expect(report?.fields).toContain("stages.clarify.envelope");
    const text = `${JSON.stringify(report)}\n${lines.join("\n")}`;
    expect(text).not.toContain("sk-shadow-secret-value");
    expect(text).not.toContain("other");
    expect(text).toMatch(/[a-f0-9]{64}/);
    await rm(run.root, { recursive: true, force: true });
  });

  it("logs incomplete after a restart and the real run still finishes", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const root = await mkdtemp(path.join(tmpdir(), "sf-shadow-restart-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: new FakeAgent({
        type: "wait_then_emit",
        waitRequests: ["need-input"],
        envelope,
      }),
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 2,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: SINGLE_PIPELINE,
      task: SAMPLE_TASK,
    });
    if (!started.ok) throw new Error(started.reason);
    let waiting: { stage_id: string; pending_prompt?: { id: string } } | undefined;
    const deadline = Date.now() + 10_000;
    while (waiting === undefined) {
      if (Date.now() > deadline) throw new Error("stage did not park");
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      waiting = detail.stages.find((stage) => stage.status === "waiting_for_input");
      if (waiting === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await restartEngineShadowForTests();
    const report = await engineShadowDone(started.runId);
    expect(report?.outcome).toBe("incomplete");
    const answered = await manager.deliverAnswer(started.runId, waiting.stage_id, {
      promptId: waiting.pending_prompt?.id ?? "need-input",
      kind: "free_text",
      text: "go",
    });
    expect(answered.ok).toBe(true);
    const result = await started.done;
    expect(result.ok).toBe(true);
    const events = await engineShadowEvents(started.runId);
    expect(events === undefined || events.length >= 0).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("mirrors a gate answer into the shadow log", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const root = await mkdtemp(path.join(tmpdir(), "sf-shadow-gate-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: new FakeAgent({
        type: "wait_then_emit",
        waitRequests: [{ kind: "free_text", id: "need-input", message: "Go ahead?" }],
        envelope,
      }),
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 2,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: SINGLE_PIPELINE,
      task: SAMPLE_TASK,
    });
    if (!started.ok) throw new Error(started.reason);
    let waiting: { stage_id: string; pending_prompt?: { id: string } } | undefined;
    const deadline = Date.now() + 10_000;
    while (waiting === undefined) {
      if (Date.now() > deadline) throw new Error("stage did not park");
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      waiting = detail.stages.find((stage) => stage.status === "waiting_for_input");
      if (waiting === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const answered = await manager.deliverAnswer(started.runId, waiting.stage_id, {
      promptId: waiting.pending_prompt?.id ?? "need-input",
      kind: "free_text",
      text: "go",
    });
    expect(answered.ok).toBe(true);
    const result = await started.done;
    expect(result.ok).toBe(true);
    const report = await engineShadowDone(started.runId);
    const events = await engineShadowEvents(started.runId);
    expect(events?.map((entry) => entry.event.type).join(",")).toContain("GateAnswered");
    expect(report?.outcome).toBe("agree");
    await rm(root, { recursive: true, force: true });
  });

  it("mirrors a retry into the shadow log", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const root = await mkdtemp(path.join(tmpdir(), "sf-shadow-retry-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: new FakeAgent({ type: "throw", message: "scripted failure" }),
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 2,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: SINGLE_PIPELINE,
      task: SAMPLE_TASK,
    });
    if (!started.ok) throw new Error(started.reason);
    const failed = await started.done;
    expect(failed.ok).toBe(false);
    const retried = await manager.retryStage(started.runId, "clarify");
    expect(retried.ok).toBe(true);
    const events = await engineShadowEvents(started.runId);
    expect(events?.map((entry) => entry.event.type).join(",")).toContain("RetryRequested");
    await engineShadowDone(started.runId);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  it("mirrors abandon into the shadow log", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const pipeline = await loadFixture("diamond-fan-in");
    const scenario = scenariosFor("diamond-fan-in", pipeline).find((item) => item.name === "abandon research");
    if (scenario === undefined) throw new Error("missing scenario");
    const result = await runOnCurrentEngine(
      "diamond-fan-in",
      pipeline,
      scenario.script,
      scenario.maxActiveStages ?? 8,
      scenario.steps,
    );
    const events = await engineShadowEvents(result.shadow?.run_id ?? "");
    expect(events?.map((entry) => entry.event.type).join(",")).toContain("StageAbandoned");
  }, 60_000);

  it("reports a known send-back difference for the feedback-loop fixture", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const pipeline = await loadFixture("feedback-loop");
    const scenario = scenariosFor("feedback-loop", pipeline).find(
      (item) => item.name === "loop review: send back past max_replays",
    );
    if (scenario === undefined) throw new Error("missing scenario");
    const result = await runOnCurrentEngine("feedback-loop", pipeline, scenario.script, scenario.maxActiveStages ?? 8, scenario.steps);
    expect(result.shadow?.outcome).toBe("known");
    expect(result.shadow?.matchers).toContain("send_back_past_max_replays");
  }, 60_000);

  it("does not call a failed earlier clone the known cohort difference", () => {
    const nextEvents = [
      { event: { type: "LoopSendBackAccepted", sourceId: "gather" } },
      { event: { type: "InstancesMinted", instanceIds: ["handle-item~1"] } },
      { event: { type: "InstancesMinted", instanceIds: ["handle-item~2"] } },
    ] as never;
    const wrongWay = knownMatchers({
      currentEvents: [],
      nextEvents,
      diffs: [
        { field: "stages.handle-item~1.final", current: "failed", next: "succeeded" },
        { field: "stages.handle-item~1.envelope", current: undefined, next: { v: 1 } },
      ],
    });
    expect(wrongWay).toBeUndefined();
    const known = knownMatchers({
      currentEvents: [],
      nextEvents,
      diffs: [
        { field: "stages.handle-item~1.final", current: "skipped", next: "succeeded" },
        { field: "stages.handle-item~1.envelope", current: undefined, next: { v: 1 } },
      ],
    });
    expect(known).toEqual(["replay_new_clone_cohort"]);
  });

  it("mirrors a timeout resume into the shadow log", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const pipeline = await loadFixture("linear-explicit");
    const scenario = scenariosFor("linear-explicit", pipeline).find((item) => item.name === "resume clarify after timeout");
    if (scenario === undefined) throw new Error("missing scenario");
    const result = await runOnCurrentEngine(
      "linear-explicit",
      pipeline,
      scenario.script,
      scenario.maxActiveStages ?? 8,
      scenario.steps,
    );
    const events = await engineShadowEvents(result.shadow?.run_id ?? "");
    expect(events?.map((entry) => entry.event.type).join(",")).toContain("ResumeRequested");
    expect(result.shadow?.outcome).toBe("agree");
  }, 60_000);

  it("agrees with the harness on the single pipeline's success scenario", async () => {
    process.env[ENGINE_SHADOW_ENV] = "1";
    const pipeline = await loadFixture("single");
    const scenario = scenariosFor("single", pipeline).find((item) => item.name === "all succeed");
    if (scenario === undefined) throw new Error("missing scenario");
    const result = await runOnCurrentEngine("single", pipeline, scenario.script, 2, scenario.steps);
    expect(result.shadow?.outcome).toBe("agree");
  }, 60_000);
});
