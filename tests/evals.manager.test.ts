import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { runWithOwner } from "../src/owner/context.js";
import { scopeOf } from "../src/server/evalRouteContext.js";
import { runByIdOr404 } from "../src/evals/read/api.js";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeEngine, type FakeEngineOptions } from "../src/evals/engine/index.js";
import { EvalRunError, EvalRunManager, type EvalRunManagerDeps } from "../src/evals/manager.js";
import type { StageCaseRunner } from "../src/evals/runner/stageCaseRunner.js";
import type { EvalEngine, EvalPlan, RunCaseResult } from "../src/evals/types.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunStore } from "../src/runstore/port.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";

let root: string;
let storeRoot: string;
let store: RunStore;

const EVAL_REL = "evals/review.eval.yaml";

function evalYaml(extra: { maxCost?: number; threshold?: number; rubric?: string } = {}): string {
  return `version: 1
id: review
type: capability
target:
  kind: stage
  pipeline: ../pipelines/feature-ship.pipeline.yaml
  stage: review
dataset: ../datasets/review.dataset.jsonl
task:
  goal: Review the change.
defaults:
  repeats: 2
  pass_threshold: ${extra.threshold ?? 0.7}
  max_cost_usd: ${extra.maxCost ?? 5}
  concurrency: 1
  judge: anthropic/claude-sonnet-4-5
graders:
  - id: verdict-ok
    type: field
    checks:
      - { path: "payload.verdict", op: equals, value: ok }
${extra.rubric ?? ""}`;
}

async function writeEval(text: string): Promise<void> {
  await writeFile(path.join(root, EVAL_REL), text);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "sf-eval-mgr-"));
  storeRoot = await mkdtemp(path.join(tmpdir(), "sf-eval-mgr-store-"));
  for (const dir of ["pipelines", "stages", "evals", "datasets"]) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  await cp(
    path.join(FIXTURES_ROOT, "pipelines", "feature-ship.pipeline.yaml"),
    path.join(root, "pipelines", "feature-ship.pipeline.yaml"),
  );
  await cp(path.join(FIXTURES_ROOT, "stages", "review.yaml"), path.join(root, "stages", "review.yaml"));
  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks: []\n",
  );
  await writeFile(
    path.join(root, "datasets", "review.dataset.jsonl"),
    ["c1", "c2", "c3", "c4"].map((id) => JSON.stringify({ id, input: { diff: `diff ${id}` } })).join("\n") + "\n",
  );
  await writeEval(evalYaml());
  store = createRunStore({ rootDir: storeRoot });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(storeRoot, { recursive: true, force: true });
});

type FakeRunnerOptions = {
  costPerCase?: number;
  verdictFor?: (caseId: string, repeatIndex: number) => string;
  delayMs?: number;
};

function fakeRunner(options: FakeRunnerOptions = {}) {
  const spend = new Map<string, number>();
  const cancelled = new Set<string>();
  const cancelListeners = new Set<() => void>();
  const calls: string[] = [];
  const runner: StageCaseRunner & { calls: string[]; cancelled: Set<string> } = {
    calls,
    cancelled,
    async runCase(plan: EvalPlan, req): Promise<RunCaseResult> {
      calls.push(`${req.caseId}:${req.repeatIndex}`);
      if (cancelled.has(req.evalRunId)) return { ok: false, code: "EVAL_CANCELLED", message: "cancelled" };
      if ((spend.get(req.evalRunId) ?? 0) >= plan.maxCostUsd) {
        return { ok: false, code: "EVAL_BUDGET_EXCEEDED", message: "limit" };
      }
      if (options.delayMs) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            cancelListeners.delete(done);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, options.delayMs);
          cancelListeners.add(done);
        });
        if (cancelled.has(req.evalRunId)) {
          return { ok: false, code: "EVAL_CANCELLED", message: "cancelled", stageRunId: "sr_cancel" };
        }
      }
      const cost = options.costPerCase ?? 0;
      spend.set(req.evalRunId, (spend.get(req.evalRunId) ?? 0) + cost);
      return {
        ok: true,
        stageRunId: `sr_${req.caseId}_${req.repeatIndex}`,
        output: {
          kind: "envelope",
          status: "success",
          summary: "done",
          payload: { verdict: options.verdictFor?.(req.caseId, req.repeatIndex) ?? "ok" },
          artifacts: [],
        },
        latencyMs: 10,
        costUsd: cost,
        tokensIn: 5,
        tokensOut: 2,
      };
    },
    async cancelAll(evalRunId) {
      cancelled.add(evalRunId);
      for (const wake of [...cancelListeners]) wake();
    },
    spend: (evalRunId) => spend.get(evalRunId) ?? 0,
    addSpend(evalRunId, usd) {
      spend.set(evalRunId, (spend.get(evalRunId) ?? 0) + usd);
    },
  };
  return runner;
}

function makeManager(
  engine: EvalEngine,
  runner: StageCaseRunner,
  extra: Partial<EvalRunManagerDeps> = {},
): EvalRunManager {
  return new EvalRunManager({
    store,
    stageRunner: runner,
    engines: () => engine,
    engineName: "fake",
    stageflowVersion: "9.9.9",
    workDirRoot: path.join(storeRoot, "eval-runs"),
    ...extra,
  });
}

const startInput = { projectRoot: "", evalPath: EVAL_REL, startedVia: "cli" as const };
const start = (manager: EvalRunManager, over: Record<string, unknown> = {}) =>
  manager.start({ ...startInput, projectRoot: root, ...over });

function fake(options: FakeEngineOptions = {}): FakeEngine {
  return new FakeEngine(options);
}

describe("EvalRunManager.start: full success", () => {
  it("persists 8 results with grades, stats summary and a completed status", async () => {
    const manager = makeManager(fake(), fakeRunner({ costPerCase: 0.01 }));
    const { evalRunId, runNumber } = await start(manager);
    expect(runNumber).toBe(1);
    const { finished, run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(finished).toBe(true);
    expect(run).toMatchObject({
      status: "completed",
      passed: true,
      resultsTotal: 8,
      resultsDone: 8,
      casesTotal: 4,
      repeats: 2,
      engineName: "fake",
      stageflowVersion: "9.9.9",
      startedVia: "cli",
      statusReason: null,
    });
    expect(run.startedAt).not.toBeNull();
    expect(run.finishedAt).not.toBeNull();
    expect(run.costUsd).toBeCloseTo(0.08, 6);
    expect(run.summary).toMatchObject({
      pass_rate: 1,
      results_executed: 8,
      results_passed: 8,
      errored: 0,
      flaky_count: 0,
    });

    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(8);
    for (const r of results) {
      expect(r).toMatchObject({ status: "completed", passed: true, score: 1, hasGraderErrors: false });
      expect(r.grades).toHaveLength(1);
      expect(r.grades[0]).toMatchObject({ graderId: "verdict-ok", status: "graded", passed: true });
      expect(r.output).toMatchObject({ status: "success", payload: { verdict: "ok" } });
    }
    expect(await store.evals.getEvalCases(LOCAL_OWNER, evalRunId)).toHaveLength(4);
    expect(manager.activeRunId()).toBeNull();
  });

  it("numbers runs 1 then 2 and bumps grader ordinals when the grader changes", async () => {
    const manager = makeManager(fake(), fakeRunner());
    const first = await start(manager);
    await manager.awaitFinished(first.evalRunId, 10_000);
    const second = await start(manager);
    await manager.awaitFinished(second.evalRunId, 10_000);
    expect(second.runNumber).toBe(2);
    const snap = async (id: string) =>
      (await store.evals.getEvalRun(LOCAL_OWNER, id))!.config as { graders: Array<{ id: string; version_ordinal: number }> };
    expect((await snap(first.evalRunId)).graders[0].version_ordinal).toBe(1);
    expect((await snap(second.evalRunId)).graders[0].version_ordinal).toBe(1);

    await writeEval(evalYaml().replace("value: ok", "value: fine"));
    const third = await start(manager);
    await manager.awaitFinished(third.evalRunId, 10_000);
    expect(third.runNumber).toBe(3);
    expect((await snap(third.evalRunId)).graders[0].version_ordinal).toBe(2);
  });

  it("scores per result and marks the run failed when below the threshold", async () => {
    const manager = makeManager(
      fake(),
      fakeRunner({ verdictFor: (caseId) => (caseId === "c1" || caseId === "c2" ? "bad" : "ok") }),
    );
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("completed");
    expect(run.passed).toBe(false);
    expect(run.summary).toMatchObject({ pass_rate: 0.5, results_passed: 4 });
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    const bad = results.filter((r) => r.caseId === "c1");
    expect(bad).toHaveLength(2);
    for (const r of bad) {
      expect(r).toMatchObject({ status: "completed", passed: false, score: 0 });
      expect(r.grades[0]).toMatchObject({ passed: false });
    }
  });

  it("scores rubric grades from the engine and adds judge cost to the run", async () => {
    await writeEval(
      evalYaml({
        rubric: `  - id: clear
    type: rubric
    rubric: Is the review actionable?
    scale: 1_to_5
    pass_at: 4
`,
      }),
    );
    const manager = makeManager(
      fake({ judgeCostUsd: 0.005, judge: () => ({ score: 5 }) }),
      fakeRunner({ costPerCase: 0.01 }),
    );
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("completed");
    expect(run.costUsd).toBeCloseTo(0.12, 6);
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results[0].grades.map((g) => g.graderId).sort()).toEqual(["clear", "verdict-ok"]);
  });
});

describe("EvalRunManager.start: validation", () => {
  it("throws EVAL_INVALID with findings and creates no row", async () => {
    await writeEval("version: 1\nid: review\nunknown_key: 1\n");
    const manager = makeManager(fake(), fakeRunner());
    const err = await start(manager).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EvalRunError);
    expect(err).toMatchObject({ code: "EVAL_INVALID" });
    expect((err as EvalRunError).findings?.length).toBeGreaterThan(0);
    const page = await store.evals.listEvalRuns(LOCAL_OWNER, { limit: 10 });
    expect(page.items).toHaveLength(0);
    expect(manager.activeRunId()).toBeNull();
  });
});

describe("EvalRunManager: one run at a time", () => {
  it("refuses a second start while active and works after it finishes", async () => {
    const manager = makeManager(fake({ delayMs: { stage_running: 20 } }), fakeRunner());
    const first = await start(manager);
    expect(manager.activeRunId()).toBe(first.evalRunId);
    await expect(start(manager)).rejects.toMatchObject({ code: "EVAL_RUN_ACTIVE" });
    await manager.awaitFinished(first.evalRunId, 10_000);
    const second = await start(manager);
    expect(second.runNumber).toBe(2);
    await manager.awaitFinished(second.evalRunId, 10_000);
  });

  it("refuses concurrent starts racing on the same tick", async () => {
    const manager = makeManager(fake(), fakeRunner());
    const results = await Promise.allSettled([start(manager), start(manager)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "EVAL_RUN_ACTIVE" });
    await manager.awaitFinished((await store.evals.listEvalRuns(LOCAL_OWNER, { limit: 5 })).items[0].evalRunId, 10_000);
  });
});

describe("EvalRunManager: budget", () => {
  it("stops at the cost limit with skipped_budget results and passed false", async () => {
    await writeEval(evalYaml({ maxCost: 0.05 }));
    const manager = makeManager(fake(), fakeRunner({ costPerCase: 0.02 }));
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run).toMatchObject({ status: "budget_stopped", passed: false, resultsDone: 8 });
    expect(run.statusReason).toBe("Reached the $0.05 cost limit");
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(8);
    expect(results.filter((r) => r.status === "completed")).toHaveLength(3);
    const skipped = results.filter((r) => r.status === "skipped_budget");
    expect(skipped).toHaveLength(5);
    for (const r of skipped) expect(r).toMatchObject({ passed: false, score: null, errorCode: "EVAL_BUDGET_EXCEEDED" });
    expect(run.summary).toMatchObject({ results_executed: 3 });
  });

  it("fills never-emitted results with skipped_budget when the engine stops early", async () => {
    await writeEval(evalYaml({ maxCost: 0.05 }));
    const quitEarly: EvalEngine = {
      name: "fake",
      version: async () => "1",
      async run(plan, io) {
        for (const c of plan.cases) {
          const res = await io.runCase({ evalRunId: plan.evalRunId, caseId: c.id, repeatIndex: 0 });
          if (!res.ok) return;
          io.onResult({ caseId: c.id, repeatIndex: 0, run: res, grades: [] });
        }
      },
    };
    const manager = makeManager(quitEarly, fakeRunner({ costPerCase: 0.03 }));
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("budget_stopped");
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(8);
    expect(results.filter((r) => r.status === "skipped_budget").length).toBeGreaterThan(0);
  });
});

describe("EvalRunManager: provider failure stop", () => {
  it("ends the run failed with the runner's stop reason and cancels the rest", async () => {
    await writeEval(evalYaml({ maxCost: 10 }));
    const base = fakeRunner();
    const reason = "Stopped after 5 consecutive provider failures; check your provider key or rate limit";
    let failures = 0;
    const runner: StageCaseRunner = {
      ...base,
      async runCase(plan, req) {
        if (failures >= 2) return { ok: false, code: "EVAL_CANCELLED", message: reason };
        failures += 1;
        return { ok: false, code: "EVAL_AGENT_EMPTY_REPLY", message: "empty" };
      },
      stopReason: () => (failures >= 2 ? reason : undefined),
    };
    const manager = makeManager(fake(), runner);
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run).toMatchObject({ status: "failed", passed: false, statusReason: reason });
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(8);
    expect(results.filter((r) => r.errorCode === "EVAL_AGENT_EMPTY_REPLY").every((r) => r.status === "error")).toBe(true);
    expect(results.filter((r) => r.status === "cancelled").length).toBeGreaterThan(0);
  });
});

describe("EvalRunManager.cancel", () => {
  it("cancels in-flight work and marks undone results cancelled", async () => {
    const runner = fakeRunner({ delayMs: 5_000 });
    const manager = makeManager(fake(), runner);
    const { evalRunId } = await start(manager);
    await waitFor(() => runner.calls.length > 0);
    expect(manager.getLive(evalRunId)?.phases.length).toBeGreaterThan(0);
    expect(await manager.cancel(evalRunId)).toBe(true);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run).toMatchObject({ status: "cancelled", passed: false, resultsDone: 8 });
    expect(runner.cancelled.has(evalRunId)).toBe(true);
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(8);
    expect(results.every((r) => r.status === "cancelled")).toBe(true);
    expect(await manager.cancel(evalRunId)).toBe(false);
    await expect(manager.cancel("er_missing")).rejects.toMatchObject({ code: "EVAL_RUN_NOT_FOUND" });
  });
});

describe("EvalRunManager.drain", () => {
  it("cancels the active run and returns only after its results are persisted", async () => {
    const runner = fakeRunner({ delayMs: 5_000 });
    const manager = makeManager(fake(), runner);
    const { evalRunId } = await start(manager);
    await waitFor(() => runner.calls.length > 0);
    const outcome = await manager.drain(10_000);
    expect(outcome).toEqual({ forced: false });
    expect(manager.isBusy()).toBe(false);
    const row = await store.evals.getEvalRun(LOCAL_OWNER, evalRunId);
    expect(row).toMatchObject({ status: "cancelled", passed: false });
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(8);
    expect(results.every((r) => r.status === "cancelled")).toBe(true);
  });

  it("is a no-op when idle and reports forced when the run cannot finish in time", async () => {
    const idle = makeManager(fake(), fakeRunner());
    expect(await idle.drain(100)).toEqual({ forced: false });

    const runner = fakeRunner({ delayMs: 5_000 });
    runner.cancelAll = async () => {};
    const stuck = makeManager(fake(), runner);
    await start(stuck);
    await waitFor(() => runner.calls.length > 0);
    expect(await stuck.drain(150)).toEqual({ forced: true });
    await stuck.cancel(stuck.activeRunId()!).catch(() => undefined);
  });
});

describe("EvalRunManager: engine failure", () => {
  it("keeps persisted results, ends failed, and stores no stack trace", async () => {
    const manager = makeManager(
      fake({ failEngineAfter: 3 }),
      fakeRunner(),
    );
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("failed");
    expect(run.passed).toBe(false);
    expect(run.statusReason).toBe("fake engine failed after 3 results");
    expect(run.statusReason).not.toMatch(/\n|at .*\(/);
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(3);
  });

  it("records EVAL_ENGINE_UNAVAILABLE as failed with its message", async () => {
    const broken: EvalEngine = {
      name: "fake",
      version: async () => "1",
      async run() {
        const err = new Error("Eval engine not installed. Run: sf eval engine install\n    at stack line");
        throw Object.assign(err, { code: "EVAL_ENGINE_UNAVAILABLE" });
      },
    };
    const manager = makeManager(broken, fakeRunner());
    const { evalRunId } = await start(manager);
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("failed");
    expect(run.statusReason).toBe("Eval engine not installed. Run: sf eval engine install");
    expect(await store.evals.listEvalResults(LOCAL_OWNER, evalRunId)).toHaveLength(0);
  });
});

describe("EvalRunManager: progress", () => {
  it("persists each result as it arrives", async () => {
    const seen: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runId = "";
    const engine: EvalEngine = {
      name: "fake",
      version: async () => "1",
      async run(plan, io) {
        runId = plan.evalRunId;
        const first = plan.cases[0];
        const res = await io.runCase({ evalRunId: plan.evalRunId, caseId: first.id, repeatIndex: 0 });
        io.onResult({ caseId: first.id, repeatIndex: 0, run: res, grades: [] });
        await gate;
        seen.push(0);
      },
    };
    const manager = makeManager(engine, fakeRunner({ costPerCase: 0.01 }));
    const started = await start(manager);
    await waitFor(async () => (await store.evals.listEvalResults(LOCAL_OWNER, started.evalRunId)).length === 1);
    const mid = await store.evals.getEvalRun(LOCAL_OWNER, started.evalRunId);
    expect(runId).toBe(started.evalRunId);
    expect(mid).toMatchObject({ status: "running", resultsDone: 1 });
    expect(mid!.costUsd).toBeCloseTo(0.01, 6);
    release();
    await manager.awaitFinished(started.evalRunId, 10_000);
  });
});

describe("EvalRunManager.tryOne", () => {
  it("counts the try run as executing while it runs, so the host callback is accepted", async () => {
    let during: boolean | undefined;
    let busyDuring: boolean | undefined;
    let id = "";
    const manager: EvalRunManager = makeManager(fake(), fakeRunner({ costPerCase: 0 }), {
      onRunStarted: (evalRunId) => {
        id = evalRunId;
        during = manager.isExecuting(evalRunId);
        busyDuring = manager.isBusy();
      },
    });
    expect(manager.isBusy()).toBe(false);
    await manager.tryOne({ projectRoot: root, evalPath: EVAL_REL, caseId: "c2" });
    expect(during).toBe(true);
    expect(busyDuring).toBe(true);
    expect(manager.isExecuting(id)).toBe(false);
    expect(manager.isBusy()).toBe(false);
  });

  it("returns grades and cost, writes no eval rows, and runs the lifecycle hooks", async () => {
    const events: string[] = [];
    const manager = makeManager(fake(), fakeRunner({ costPerCase: 0.02 }), {
      onRunStarted: (id) => void events.push(`start:${id.startsWith("er_")}`),
      onRunFinished: () => void events.push("finish"),
    });
    const out = await manager.tryOne({ projectRoot: root, evalPath: EVAL_REL, caseId: "c2" });
    expect(out.result).toMatchObject({ caseId: "c2", status: "completed", passed: true, score: 1 });
    expect(out.grades).toHaveLength(1);
    expect(out.grades[0]).toMatchObject({ graderId: "verdict-ok", passed: true });
    expect(out.stageRunId).toBe("sr_c2_0");
    expect(out.costUsd).toBeCloseTo(0.02, 6);
    expect(events).toEqual(["start:true", "finish"]);
    expect((await store.evals.listEvalRuns(LOCAL_OWNER, { limit: 10 })).items).toHaveLength(0);
    expect(manager.activeRunId()).toBeNull();
  });

  it("runs an inline case and an unsaved definition", async () => {
    const manager = makeManager(fake(), fakeRunner());
    const out = await manager.tryOne({
      projectRoot: root,
      evalPath: EVAL_REL,
      definition: evalYaml().replace("value: ok", "value: other"),
      case: { input: { diff: "inline" } },
    });
    expect(out.result).toMatchObject({ caseId: "try", status: "completed", passed: false });
  });

  it("is refused while a run is active, and a run is refused while a try is active", async () => {
    const manager = makeManager(fake({ delayMs: { stage_running: 60 } }), fakeRunner());
    const run = await start(manager);
    await expect(manager.tryOne({ projectRoot: root, evalPath: EVAL_REL, caseId: "c1" })).rejects.toMatchObject({
      code: "EVAL_RUN_ACTIVE",
    });
    await manager.awaitFinished(run.evalRunId, 10_000);

    const trying = manager.tryOne({ projectRoot: root, evalPath: EVAL_REL, caseId: "c1" });
    await expect(start(manager)).rejects.toMatchObject({ code: "EVAL_RUN_ACTIVE" });
    await trying;
    expect(manager.activeRunId()).toBeNull();
  });
});

describe("EvalRunManager.recoverOnBoot", () => {
  it("turns queued and running runs into failed", async () => {
    const mk = async (status: "queued" | "running", n: number) => {
      const row = await store.evals.createEvalRun(LOCAL_OWNER, {
        projectRoot: root,
        evalId: `e${n}`,
        evalPath: `evals/e${n}.eval.yaml`,
        evalHash: "h",
        targetKind: "stage",
        targetRef: { file: "stages/review.yaml" },
        targetVersionHash: "t",
        datasetPath: "datasets/d.jsonl",
        datasetHash: "d",
        config: {},
        configFingerprint: "abcd1234",
        configComponents: {},
        status,
        repeats: 1,
        passThreshold: 0.8,
        maxCostUsd: 1,
        casesTotal: 2,
        resultsTotal: 2,
        engineName: "fake",
        engineVersion: "1",
        stageflowVersion: "9.9.9",
        startedVia: "cli",
      });
      return row.evalRunId;
    };
    const queued = await mk("queued", 1);
    const running = await mk("running", 2);
    const manager = makeManager(fake(), fakeRunner());
    const recovered = await manager.recoverOnBoot();
    expect(recovered.sort()).toEqual([queued, running].sort());
    for (const id of [queued, running]) {
      const run = await store.evals.getEvalRun(LOCAL_OWNER, id);
      expect(run).toMatchObject({
        status: "failed",
        passed: false,
        statusReason: "Host stopped while the run was in progress",
      });
      expect(run!.finishedAt).not.toBeNull();
    }
    expect(await manager.recoverOnBoot()).toEqual([]);
  });
});

describe("EvalRunManager: request owner", () => {
  const OTHER = ownerScope("other");

  it("runs under the owner that started it, and other owners neither see nor control the run", async () => {
    const runner = fakeRunner({ delayMs: 200 });
    const manager = makeManager(fake(), runner);
    const { evalRunId, runNumber } = await runWithOwner(OTHER, () => start(manager));
    expect(runNumber).toBe(1);
    await waitFor(() => runner.calls.length > 0);

    expect(await store.evals.getEvalRun(LOCAL_OWNER, evalRunId)).toBeNull();
    expect(manager.getLive(evalRunId)).toBeNull();
    await expect(manager.cancel(evalRunId)).rejects.toMatchObject({ code: "EVAL_RUN_NOT_FOUND" });
    await expect(manager.awaitFinished(evalRunId, 10)).rejects.toMatchObject({ code: "EVAL_RUN_NOT_FOUND" });
    await expect(runByIdOr404(scopeOf({ store }), evalRunId)).rejects.toMatchObject({ code: "EVAL_RUN_NOT_FOUND" });

    const { finished, run } = await runWithOwner(OTHER, () => manager.awaitFinished(evalRunId, 10_000));
    expect(finished).toBe(true);
    expect(run).toMatchObject({ status: "completed", resultsDone: 8 });
    expect(await store.evals.listEvalResults(OTHER, evalRunId)).toHaveLength(8);
    expect(await store.evals.listEvalResults(LOCAL_OWNER, evalRunId)).toEqual([]);
    expect((await runWithOwner(OTHER, () => runByIdOr404(scopeOf({ store }), evalRunId))).evalRunId).toBe(evalRunId);
    expect((await start(makeManager(fake(), fakeRunner()))).runNumber).toBe(1);
  });

  it("recovers interrupted runs of every owner at boot", async () => {
    const mk = (owner: typeof OTHER, evalId: string) =>
      store.evals.createEvalRun(owner, {
        projectRoot: root,
        evalId,
        evalPath: `evals/${evalId}.eval.yaml`,
        evalHash: "h",
        targetKind: "stage",
        targetRef: { file: "stages/review.yaml" },
        targetVersionHash: "t",
        datasetPath: "datasets/d.jsonl",
        datasetHash: "d",
        config: {},
        configFingerprint: "abcd1234",
        configComponents: {},
        status: "running",
        repeats: 1,
        passThreshold: 0.8,
        maxCostUsd: 1,
        casesTotal: 2,
        resultsTotal: 2,
        engineName: "fake",
        engineVersion: "1",
        stageflowVersion: "9.9.9",
        startedVia: "cli",
      });
    const ours = await mk(LOCAL_OWNER, "e1");
    const theirs = await mk(OTHER, "e2");
    const recovered = await makeManager(fake(), fakeRunner()).recoverOnBoot();
    expect(recovered.sort()).toEqual([ours.evalRunId, theirs.evalRunId].sort());
    expect(await store.evals.getEvalRun(OTHER, theirs.evalRunId)).toMatchObject({ status: "failed" });
    expect(await store.evals.getEvalRun(LOCAL_OWNER, ours.evalRunId)).toMatchObject({ status: "failed" });
  });
});

describe("EvalRunManager.awaitFinished", () => {
  it("returns finished false when the timeout elapses first", async () => {
    const runner = fakeRunner({ delayMs: 5_000 });
    const manager = makeManager(fake(), runner);
    const { evalRunId } = await start(manager);
    const waited = await manager.awaitFinished(evalRunId, 50);
    expect(waited.finished).toBe(false);
    expect(["queued", "running"]).toContain(waited.run.status);
    await manager.cancel(evalRunId);
    const done = await manager.awaitFinished(evalRunId, 10_000);
    expect(done.finished).toBe(true);
  });

  it("answers from the store for a finished run and rejects unknown ids", async () => {
    const manager = makeManager(fake(), fakeRunner());
    const { evalRunId } = await start(manager);
    await manager.awaitFinished(evalRunId, 10_000);
    const again = await makeManager(fake(), fakeRunner()).awaitFinished(evalRunId, 10);
    expect(again.finished).toBe(true);
    await expect(manager.awaitFinished("er_nope", 10)).rejects.toMatchObject({ code: "EVAL_RUN_NOT_FOUND" });
  });
});

describe("EvalRunManager: work directory", () => {
  it("removes the engine work directory unless STAGEFLOW_EVALS_KEEP_WORKDIR=1", async () => {
    const workDirRoot = path.join(storeRoot, "wd");
    let planned = "";
    const engine: EvalEngine = {
      name: "fake",
      version: async () => "1",
      async run(plan) {
        planned = plan.evalRunId;
        await mkdir(path.join(workDirRoot, plan.evalRunId), { recursive: true });
        await writeFile(path.join(workDirRoot, plan.evalRunId, "x"), "x");
      },
    };
    const manager = makeManager(engine, fakeRunner(), { workDirRoot });
    const a = await start(manager);
    await manager.awaitFinished(a.evalRunId, 10_000);
    await expect(readFile(path.join(workDirRoot, planned, "x"))).rejects.toThrow();

    process.env.STAGEFLOW_EVALS_KEEP_WORKDIR = "1";
    try {
      const b = await start(manager);
      await manager.awaitFinished(b.evalRunId, 10_000);
      expect(await readFile(path.join(workDirRoot, planned, "x"), "utf8")).toBe("x");
    } finally {
      delete process.env.STAGEFLOW_EVALS_KEEP_WORKDIR;
    }
  });
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
