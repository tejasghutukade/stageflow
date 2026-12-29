import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EvalStoreError } from "../evals/storeError.js";
import type { EvalStorePort } from "../evals/storePort.js";
import type { CreateEvalRunInput, EvalResultInput } from "../evals/storeTypes.js";
import type { SuggestionInput } from "../evals/triage/types.js";
import { LOCAL_OWNER, ownerScope } from "../owner/ownerScope.js";

export type EvalStoreFixture = {
  store: EvalStorePort;
  dispose?: () => Promise<void> | void;
};

const OTHER = ownerScope("other");
const ROOT = "/projects/demo";

function runInput(extra: Partial<CreateEvalRunInput> = {}): CreateEvalRunInput {
  return {
    projectRoot: ROOT,
    evalId: "triage",
    evalPath: "evals/triage.eval.yaml",
    evalHash: "eh",
    targetKind: "stage",
    targetRef: { pipeline_path: "pipelines/p.pipeline.yaml", stage_id: "s" },
    targetVersionHash: "th",
    datasetPath: "datasets/d.jsonl",
    datasetHash: "dh",
    config: { graders: [{ id: "g1", type: "contains", hash: "h1" }] },
    configFingerprint: "fp",
    configComponents: { eval: "eh" },
    repeats: 1,
    passThreshold: 0.8,
    maxCostUsd: 5,
    casesTotal: 2,
    resultsTotal: 2,
    engineName: "fake",
    engineVersion: "1",
    stageflowVersion: "0.0.0",
    startedVia: "cli",
    ...extra,
  };
}

function result(evalRunId: string, caseId: string, extra: Partial<EvalResultInput> = {}): EvalResultInput {
  return { evalRunId, caseId, repeatIndex: 0, status: "completed", passed: false, ...extra };
}

function suggestion(caseId: string, extra: Partial<SuggestionInput> = {}): SuggestionInput {
  return {
    caseId,
    repeatIndex: 0,
    source: "jev",
    bucket: "agent_wrong",
    failureType: "Wrong tone",
    confidence: 0.9,
    bucketProbabilities: { agent_wrong: 0.9, grader_wrong: 0.05, case_wrong: 0.03, unclear: 0.02 },
    graderFalseAlarms: [],
    model: "jev-1",
    promptVersion: 1,
    batchId: "b1",
    costUsd: 0.01,
    stateTruncated: false,
    ...extra,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  // The HTTP routes and MCP tools recognise a store failure by this class.
  expect(error).toBeInstanceOf(EvalStoreError);
  expect((error as EvalStoreError).code).toBe(code);
}

/**
 * Behaviour every `EvalStorePort` keeps: run numbering, progress and finish, results with grades,
 * reviews and tags, grader versions, labels and calibrations, failure suggestions, the delete
 * cascade and owner isolation.
 */
export function defineEvalStoreConformance(
  name: string,
  create: () => EvalStoreFixture | Promise<EvalStoreFixture>,
): void {
  describe(`eval store (${name})`, () => {
    let fixture: EvalStoreFixture;
    let store: EvalStorePort;

    beforeEach(async () => {
      fixture = await create();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    /** A run with cases `a` (position 0) and `b` (position 1). */
    async function seededRun(extra: Partial<CreateEvalRunInput> = {}, owner = LOCAL_OWNER) {
      const run = await store.createEvalRun(owner, runInput(extra));
      await store.insertEvalCases(owner, run.evalRunId, [
        { caseId: "a", position: 0, case: { input: { q: "a" } } },
        { caseId: "b", position: 1, case: { input: { q: "b" } } },
      ]);
      return run;
    }

    describe("runs", () => {
      it("numbers runs per project and eval, starting at 1", async () => {
        const first = await store.createEvalRun(LOCAL_OWNER, runInput());
        const second = await store.createEvalRun(LOCAL_OWNER, runInput());
        const otherEval = await store.createEvalRun(LOCAL_OWNER, runInput({ evalId: "other" }));
        const otherRoot = await store.createEvalRun(LOCAL_OWNER, runInput({ projectRoot: "/projects/else" }));
        expect([first.runNumber, second.runNumber, otherEval.runNumber, otherRoot.runNumber]).toEqual([1, 2, 1, 1]);
        expect(first.evalRunId).not.toBe(second.evalRunId);
        expect((await store.getEvalRunByNumber(LOCAL_OWNER, ROOT, "triage", 2))?.evalRunId).toBe(second.evalRunId);
        expect(await store.getEvalRunByNumber(LOCAL_OWNER, ROOT, "triage", 3)).toBeNull();
      });

      it("stores the config snapshot and starts a run queued with no progress", async () => {
        const run = await store.createEvalRun(LOCAL_OWNER, runInput({ label: "nightly", callerId: "ci" }));
        expect(run).toMatchObject({
          status: "queued",
          statusReason: null,
          passed: null,
          resultsDone: 0,
          costUsd: 0,
          summary: null,
          startedAt: null,
          finishedAt: null,
          label: "nightly",
          callerId: "ci",
          config: { graders: [{ id: "g1", type: "contains", hash: "h1" }] },
          targetRef: { pipeline_path: "pipelines/p.pipeline.yaml", stage_id: "s" },
        });
        expect(await store.getEvalRun(LOCAL_OWNER, run.evalRunId)).toEqual(run);
        expect(await store.getEvalRun(LOCAL_OWNER, "er_missing")).toBeNull();
      });

      it("records progress and the finish", async () => {
        const run = await store.createEvalRun(LOCAL_OWNER, runInput());
        await store.updateEvalRunProgress(LOCAL_OWNER, run.evalRunId, {
          status: "running",
          startedAt: "2026-01-01T00:00:00.000Z",
        });
        await store.updateEvalRunProgress(LOCAL_OWNER, run.evalRunId, { resultsDone: 1, costUsd: 0.25 });
        expect(await store.getEvalRun(LOCAL_OWNER, run.evalRunId)).toMatchObject({
          status: "running",
          startedAt: "2026-01-01T00:00:00.000Z",
          resultsDone: 1,
          costUsd: 0.25,
        });
        await store.finishEvalRun(LOCAL_OWNER, run.evalRunId, {
          status: "completed",
          passed: true,
          summary: { pass_rate: 1 },
          finishedAt: "2026-01-01T00:01:00.000Z",
        });
        expect(await store.getEvalRun(LOCAL_OWNER, run.evalRunId)).toMatchObject({
          status: "completed",
          statusReason: null,
          passed: true,
          summary: { pass_rate: 1 },
          finishedAt: "2026-01-01T00:01:00.000Z",
        });
      });

      it("rejects progress and finish for a run that does not exist", async () => {
        await expectCode(store.updateEvalRunProgress(LOCAL_OWNER, "er_missing", { resultsDone: 1 }), "EVAL_RUN_NOT_FOUND");
        await expectCode(
          store.finishEvalRun(LOCAL_OWNER, "er_missing", {
            status: "failed",
            passed: false,
            summary: {},
            finishedAt: "2026-01-01T00:00:00.000Z",
          }),
          "EVAL_RUN_NOT_FOUND",
        );
      });

      it("lists runs newest first, filtered, a page at a time", async () => {
        const first = await store.createEvalRun(LOCAL_OWNER, runInput());
        await tick();
        const second = await store.createEvalRun(LOCAL_OWNER, runInput());
        await tick();
        const other = await store.createEvalRun(LOCAL_OWNER, runInput({ evalId: "other" }));
        await store.updateEvalRunProgress(LOCAL_OWNER, second.evalRunId, { status: "running" });

        const all = await store.listEvalRuns(LOCAL_OWNER, { limit: 10 });
        expect(all.items.map((r) => r.evalRunId)).toEqual([other.evalRunId, second.evalRunId, first.evalRunId]);
        expect(all.nextCursor).toBeNull();

        const page1 = await store.listEvalRuns(LOCAL_OWNER, { projectRoot: ROOT, evalId: "triage", limit: 1 });
        expect(page1.items.map((r) => r.evalRunId)).toEqual([second.evalRunId]);
        expect(page1.nextCursor).not.toBeNull();
        const page2 = await store.listEvalRuns(LOCAL_OWNER, {
          projectRoot: ROOT,
          evalId: "triage",
          limit: 1,
          cursor: page1.nextCursor!,
        });
        expect(page2.items.map((r) => r.evalRunId)).toEqual([first.evalRunId]);
        expect(page2.nextCursor).toBeNull();

        const running = await store.listEvalRuns(LOCAL_OWNER, { status: "running", limit: 10 });
        expect(running.items.map((r) => r.evalRunId)).toEqual([second.evalRunId]);
      });

      it("finds runs by the stage run or subject a result names", async () => {
        const stageRun = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(stageRun.evalRunId, "a", { stageRunId: "run_1" }));
        const agentRun = await seededRun({ targetKind: "agent", targetRef: { agent_id: "support", revision: 1 } });
        await store.upsertEvalResult(LOCAL_OWNER, result(agentRun.evalRunId, "a", { subjectRef: "sess_1" }));

        const byStage = await store.listEvalRuns(LOCAL_OWNER, { stageRunId: "run_1", limit: 10 });
        expect(byStage.items.map((r) => r.evalRunId)).toEqual([stageRun.evalRunId]);
        const bySubject = await store.listEvalRuns(LOCAL_OWNER, { subjectRef: "sess_1", limit: 10 });
        expect(bySubject.items.map((r) => r.evalRunId)).toEqual([agentRun.evalRunId]);
        expect(await store.listEvalSubjectRefs(LOCAL_OWNER, agentRun.evalRunId, "agent")).toEqual(["sess_1"]);
        expect(await store.listEvalSubjectRefs(LOCAL_OWNER, agentRun.evalRunId, "stage")).toEqual([]);
        expect(await store.listEvalSubjectRefs(LOCAL_OWNER, stageRun.evalRunId, "stage")).toEqual(["run_1"]);
      });
    });

    describe("cases and results", () => {
      it("keeps cases in position order", async () => {
        const run = await store.createEvalRun(LOCAL_OWNER, runInput());
        await store.insertEvalCases(LOCAL_OWNER, run.evalRunId, [
          { caseId: "z", position: 1, case: { n: 2 } },
          { caseId: "y", position: 0, case: { n: 1 } },
        ]);
        expect(await store.getEvalCases(LOCAL_OWNER, run.evalRunId)).toEqual([
          { evalRunId: run.evalRunId, caseId: "y", position: 0, case: { n: 1 } },
          { evalRunId: run.evalRunId, caseId: "z", position: 1, case: { n: 2 } },
        ]);
      });

      it("stores results with grades in case order and replaces the grades on upsert", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(
          LOCAL_OWNER,
          result(run.evalRunId, "b", {
            passed: true,
            score: 1,
            stageRunId: "run_b",
            output: { summary: "ok" },
            grades: [{ graderId: "g1", graderType: "contains", status: "graded", passed: true, score: 1 }],
          }),
        );
        await store.upsertEvalResult(
          LOCAL_OWNER,
          result(run.evalRunId, "a", {
            grades: [
              { graderId: "g1", graderType: "contains", status: "graded", passed: false, score: 0, reason: "missing" },
              { graderId: "g2", graderType: "rubric", status: "error", errorCode: "JUDGE_FAILED" },
            ],
          }),
        );
        const listed = await store.listEvalResults(LOCAL_OWNER, run.evalRunId);
        expect(listed.map((r) => r.caseId)).toEqual(["a", "b"]);
        expect(listed[1]).toMatchObject({
          passed: true,
          score: 1,
          stageRunId: "run_b",
          subjectRef: "run_b",
          output: { summary: "ok" },
          hasGraderErrors: false,
          budgetWarnings: null,
        });
        expect(listed[0]!.grades.map((g) => [g.graderId, g.status, g.passed, g.reason, g.errorCode])).toEqual([
          ["g1", "graded", false, "missing", null],
          ["g2", "error", null, null, "JUDGE_FAILED"],
        ]);

        await store.upsertEvalResult(
          LOCAL_OWNER,
          result(run.evalRunId, "a", {
            passed: true,
            grades: [{ graderId: "g1", graderType: "contains", status: "graded", passed: true }],
          }),
        );
        const forCase = await store.getEvalResultsForCase(LOCAL_OWNER, run.evalRunId, "a");
        expect(forCase).toHaveLength(1);
        expect(forCase[0]!.passed).toBe(true);
        expect(forCase[0]!.grades.map((g) => g.graderId)).toEqual(["g1"]);
        expect(await store.listGradedResultKeys(LOCAL_OWNER, run.evalRunId, "g1")).toEqual([
          { caseId: "a", repeatIndex: 0 },
          { caseId: "b", repeatIndex: 0 },
        ]);
        expect(await store.listGradedResultKeys(LOCAL_OWNER, run.evalRunId, "g2")).toEqual([]);
      });
    });

    describe("reviews and tags", () => {
      it("sets a label and a note, keeps the note when only the label changes", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        const labeled = await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { label: "fail", note: "too short" });
        expect(labeled).toMatchObject({ label: "fail", note: "too short", tags: [] });
        expect(labeled.createdAt).not.toBeNull();
        const relabeled = await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { label: "pass" });
        expect(relabeled).toMatchObject({ label: "pass", note: "too short" });
        const renoted = await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { note: null });
        expect(renoted).toMatchObject({ label: "pass", note: null });
      });

      it("refuses a note without a label and a review of a missing result", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        await expect(store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { note: "why" })).rejects.toThrow(
          "A review note needs a pass or fail label",
        );
        await expectCode(store.putEvalReview(LOCAL_OWNER, run.evalRunId, "b", 0, { label: "pass" }), "EVAL_RUN_NOT_FOUND");
      });

      it("replaces tags on a failed result, adds them to the vocabulary and refuses them on a passed one", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "b", { passed: true }));
        await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { tags: ["Tone", " tone ", "Length"] });
        let reviews = await store.getEvalReviews(LOCAL_OWNER, run.evalRunId);
        expect(reviews).toHaveLength(1);
        expect(reviews[0]).toMatchObject({ caseId: "a", label: null, tags: ["Tone", "Length"] });
        await tick();
        await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { tags: ["length", "Facts"] });
        reviews = await store.getEvalReviews(LOCAL_OWNER, run.evalRunId);
        expect(reviews[0]!.tags).toEqual(["Length", "Facts"]);
        expect(await store.listFailureTypes(LOCAL_OWNER, ROOT, "triage")).toEqual(["Facts", "Length", "Tone"]);
        await expectCode(
          store.putEvalReview(LOCAL_OWNER, run.evalRunId, "b", 0, { tags: ["Tone"] }),
          "EVAL_TAGS_ON_PASSED_RESULT",
        );
        await expect(store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { tags: [" "] })).rejects.toThrow(
          /Failure type must be/,
        );
      });
    });

    describe("grader versions", () => {
      it("gives each new grader hash the next ordinal and returns the stored one for a known hash", async () => {
        expect(
          await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [
            { graderId: "g1", graderHash: "a" },
            { graderId: "g2", graderHash: "x" },
          ]),
        ).toEqual({ g1: 1, g2: 1 });
        expect(await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [{ graderId: "g1", graderHash: "b" }])).toEqual({
          g1: 2,
        });
        expect(await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [{ graderId: "g1", graderHash: "a" }])).toEqual({
          g1: 1,
        });
        expect(await store.recordGraderVersions(LOCAL_OWNER, ROOT, "other", [{ graderId: "g1", graderHash: "b" }])).toEqual({
          g1: 1,
        });
      });
    });

    describe("grader labels and calibrations", () => {
      it("sets, changes and clears a grader label on a stored result", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        const set = await store.putEvalGraderLabel(LOCAL_OWNER, run.evalRunId, "a", 0, "g1", { label: "fail", note: "n" });
        expect(set).toMatchObject({ evalRunId: run.evalRunId, caseId: "a", graderId: "g1", label: "fail", note: "n" });
        const changed = await store.putEvalGraderLabel(LOCAL_OWNER, run.evalRunId, "a", 0, "g1", { label: "pass" });
        expect(changed).toMatchObject({ label: "pass", note: "n", createdAt: set!.createdAt });
        expect(await store.listEvalGraderLabels(LOCAL_OWNER, run.evalRunId)).toHaveLength(1);
        expect(await store.putEvalGraderLabel(LOCAL_OWNER, run.evalRunId, "a", 0, "g1", { label: null })).toBeNull();
        expect(await store.listEvalGraderLabels(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        await expectCode(
          store.putEvalGraderLabel(LOCAL_OWNER, run.evalRunId, "b", 0, "g1", { label: "pass" }),
          "EVAL_RUN_NOT_FOUND",
        );
      });

      it("lists labels across the eval's runs, newest first", async () => {
        const first = await seededRun();
        const second = await seededRun();
        const otherEval = await seededRun({ evalId: "other" });
        for (const run of [first, second, otherEval]) await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        await store.putEvalGraderLabel(LOCAL_OWNER, first.evalRunId, "a", 0, "g1", { label: "pass" });
        await tick();
        await store.putEvalGraderLabel(LOCAL_OWNER, second.evalRunId, "a", 0, "g1", { label: "fail" });
        await store.putEvalGraderLabel(LOCAL_OWNER, second.evalRunId, "a", 0, "g2", { label: "fail" });
        await store.putEvalGraderLabel(LOCAL_OWNER, otherEval.evalRunId, "a", 0, "g1", { label: "fail" });
        const labels = await store.listEvalGraderLabelsForEval(LOCAL_OWNER, ROOT, "triage", "g1");
        expect(labels.map((l) => [l.evalRunId, l.label])).toEqual([
          [second.evalRunId, "fail"],
          [first.evalRunId, "pass"],
        ]);
      });

      it("stores calibrations and lists them newest first, candidates only on request", async () => {
        const base = {
          projectRoot: ROOT,
          evalId: "triage",
          graderId: "g1",
          graderHash: "h1",
          judge: "anthropic/claude",
          promptVersion: 1,
          split: "all" as const,
          stats: { agreement: 0.9 },
          disagreements: [],
          costUsd: 0.1,
        };
        const saved = await store.insertEvalCalibration(LOCAL_OWNER, { ...base, candidate: false });
        expect(saved.id).toMatch(/^cal_/);
        await tick();
        const candidate = await store.insertEvalCalibration(LOCAL_OWNER, { ...base, candidate: true });
        await store.insertEvalCalibration(LOCAL_OWNER, { ...base, graderId: "g2", candidate: false });
        expect((await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage", "g1")).map((c) => c.id)).toEqual([saved.id]);
        expect((await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage", "g1", true)).map((c) => c.id)).toEqual([
          candidate.id,
          saved.id,
        ]);
        expect(await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage", undefined, true, 1)).toHaveLength(1);
        expect(await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage")).toHaveLength(2);
        expect((await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage", "g1"))[0]).toMatchObject({
          stats: { agreement: 0.9 },
          disagreements: [],
          candidate: false,
        });
      });
    });

    describe("failure suggestions", () => {
      it("upserts pending suggestions and keeps accepted and dismissed ones", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "b"));
        const written = await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [suggestion("b"), suggestion("a")]);
        expect(written.map((s) => [s.caseId, s.status])).toEqual([
          ["b", "pending"],
          ["a", "pending"],
        ]);
        const rewritten = await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [
          suggestion("a", { bucket: "case_wrong", failureType: null }),
        ]);
        expect(rewritten[0]).toMatchObject({ id: written[1]!.id, bucket: "case_wrong", failureType: null });

        expect(await store.dismissEvalSuggestions(LOCAL_OWNER, run.evalRunId, [written[0]!.id, "sg_missing"])).toBe(1);
        expect(await store.dismissEvalSuggestions(LOCAL_OWNER, run.evalRunId, [written[0]!.id])).toBe(0);
        expect(await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [suggestion("b")])).toEqual([]);

        const listed = await store.listEvalSuggestions(LOCAL_OWNER, run.evalRunId);
        expect(listed.map((s) => [s.caseId, s.status])).toEqual([
          ["a", "pending"],
          ["b", "dismissed"],
        ]);
        expect((await store.listEvalSuggestions(LOCAL_OWNER, run.evalRunId, "pending")).map((s) => s.caseId)).toEqual(["a"]);
      });

      it("accepts pending suggestions by adding their tags to the result", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "b", { passed: true }));
        await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { tags: ["Existing"] });
        const [a, b] = await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [suggestion("a"), suggestion("b")]);
        expect(await store.acceptEvalSuggestions(LOCAL_OWNER, run.evalRunId, [a!.id, b!.id])).toEqual({
          accepted: 1,
          tagged: 1,
        });
        const review = (await store.getEvalReviews(LOCAL_OWNER, run.evalRunId)).find((r) => r.caseId === "a");
        expect(review?.tags).toEqual(["Existing", "Wrong tone", "bucket:agent_wrong"]);
        const statuses = await store.listEvalSuggestions(LOCAL_OWNER, run.evalRunId);
        expect(statuses.map((s) => [s.caseId, s.status])).toEqual([
          ["a", "accepted"],
          ["b", "pending"],
        ]);
        expect(await store.acceptEvalSuggestions(LOCAL_OWNER, run.evalRunId, [a!.id])).toEqual({ accepted: 0, tagged: 0 });
      });
    });

    describe("delete", () => {
      it("deletes the run with its rows and returns the stage runs it started", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a", { stageRunId: "run_2" }));
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "b", { stageRunId: "run_1" }));
        await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { label: "fail", tags: ["Tone"] });
        await store.putEvalGraderLabel(LOCAL_OWNER, run.evalRunId, "a", 0, "g1", { label: "fail" });
        await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [suggestion("a")]);

        expect(await store.deleteEvalRun(LOCAL_OWNER, run.evalRunId)).toEqual(["run_1", "run_2"]);
        expect(await store.getEvalRun(LOCAL_OWNER, run.evalRunId)).toBeNull();
        expect(await store.getEvalCases(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalResults(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        expect(await store.getEvalReviews(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalGraderLabels(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalSuggestions(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalRuns(LOCAL_OWNER, { stageRunId: "run_1", limit: 10 })).toEqual({
          items: [],
          nextCursor: null,
        });
        await expectCode(store.deleteEvalRun(LOCAL_OWNER, run.evalRunId), "EVAL_RUN_NOT_FOUND");
      });

      it("keeps numbering after a delete", async () => {
        const first = await store.createEvalRun(LOCAL_OWNER, runInput());
        await store.deleteEvalRun(LOCAL_OWNER, first.evalRunId);
        expect((await store.createEvalRun(LOCAL_OWNER, runInput())).runNumber).toBe(2);
      });
    });

    describe("owner isolation", () => {
      it("hides another owner's runs and their rows", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a", { stageRunId: "run_1" }));
        await store.putEvalReview(LOCAL_OWNER, run.evalRunId, "a", 0, { label: "fail", tags: ["Tone"] });
        await store.putEvalGraderLabel(LOCAL_OWNER, run.evalRunId, "a", 0, "g1", { label: "fail" });
        await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [suggestion("a")]);

        expect(await store.getEvalRun(OTHER, run.evalRunId)).toBeNull();
        expect(await store.getEvalRunByNumber(OTHER, ROOT, "triage", 1)).toBeNull();
        expect((await store.listEvalRuns(OTHER, { limit: 10 })).items).toEqual([]);
        expect((await store.listEvalRuns(OTHER, { stageRunId: "run_1", limit: 10 })).items).toEqual([]);
        expect(await store.getEvalCases(OTHER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalResults(OTHER, run.evalRunId)).toEqual([]);
        expect(await store.getEvalResultsForCase(OTHER, run.evalRunId, "a")).toEqual([]);
        expect(await store.listGradedResultKeys(OTHER, run.evalRunId, "g1")).toEqual([]);
        expect(await store.getEvalReviews(OTHER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalGraderLabels(OTHER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalGraderLabelsForEval(OTHER, ROOT, "triage", "g1")).toEqual([]);
        expect(await store.listEvalSuggestions(OTHER, run.evalRunId)).toEqual([]);
        expect(await store.listEvalSubjectRefs(OTHER, run.evalRunId, "stage")).toEqual([]);
        expect(await store.listFailureTypes(OTHER, ROOT, "triage")).toEqual([]);
      });

      it("refuses another owner's writes to a run", async () => {
        const run = await seededRun();
        await store.upsertEvalResult(LOCAL_OWNER, result(run.evalRunId, "a"));
        const [s] = await store.upsertEvalSuggestions(LOCAL_OWNER, run.evalRunId, [suggestion("a")]);

        await expectCode(store.insertEvalCases(OTHER, run.evalRunId, [{ caseId: "c", position: 2, case: {} }]), "EVAL_RUN_NOT_FOUND");
        await expectCode(store.upsertEvalResult(OTHER, result(run.evalRunId, "b")), "EVAL_RUN_NOT_FOUND");
        await expectCode(store.updateEvalRunProgress(OTHER, run.evalRunId, { resultsDone: 9 }), "EVAL_RUN_NOT_FOUND");
        await expectCode(
          store.finishEvalRun(OTHER, run.evalRunId, {
            status: "failed",
            passed: false,
            summary: {},
            finishedAt: "2026-01-01T00:00:00.000Z",
          }),
          "EVAL_RUN_NOT_FOUND",
        );
        await expectCode(store.putEvalReview(OTHER, run.evalRunId, "a", 0, { label: "pass" }), "EVAL_RUN_NOT_FOUND");
        await expectCode(store.putEvalGraderLabel(OTHER, run.evalRunId, "a", 0, "g1", { label: "pass" }), "EVAL_RUN_NOT_FOUND");
        await expectCode(store.upsertEvalSuggestions(OTHER, run.evalRunId, [suggestion("a")]), "EVAL_RUN_NOT_FOUND");
        expect(await store.dismissEvalSuggestions(OTHER, run.evalRunId, [s!.id])).toBe(0);
        expect(await store.acceptEvalSuggestions(OTHER, run.evalRunId, [s!.id])).toEqual({ accepted: 0, tagged: 0 });
        await expectCode(store.deleteEvalRun(OTHER, run.evalRunId), "EVAL_RUN_NOT_FOUND");

        expect(await store.getEvalRun(LOCAL_OWNER, run.evalRunId)).toMatchObject({ resultsDone: 0, status: "queued" });
        expect((await store.getEvalCases(LOCAL_OWNER, run.evalRunId)).map((c) => c.caseId)).toEqual(["a", "b"]);
        expect(await store.getEvalReviews(LOCAL_OWNER, run.evalRunId)).toEqual([]);
        expect((await store.listEvalSuggestions(LOCAL_OWNER, run.evalRunId)).map((x) => x.status)).toEqual(["pending"]);
      });

      it("keeps numbering, grader versions and calibrations per owner", async () => {
        await store.createEvalRun(LOCAL_OWNER, runInput());
        await store.createEvalRun(LOCAL_OWNER, runInput());
        const theirs = await store.createEvalRun(OTHER, runInput());
        expect(theirs.runNumber).toBe(1);
        expect((await store.getEvalRunByNumber(OTHER, ROOT, "triage", 1))?.evalRunId).toBe(theirs.evalRunId);

        await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [{ graderId: "g1", graderHash: "a" }]);
        await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [{ graderId: "g1", graderHash: "b" }]);
        expect(await store.recordGraderVersions(OTHER, ROOT, "triage", [{ graderId: "g1", graderHash: "b" }])).toEqual({ g1: 1 });

        await store.insertEvalCalibration(LOCAL_OWNER, {
          projectRoot: ROOT,
          evalId: "triage",
          graderId: "g1",
          graderHash: "h1",
          judge: "j",
          promptVersion: 1,
          split: "all",
          candidate: false,
          stats: {},
          disagreements: [],
          costUsd: 0,
        });
        expect(await store.listEvalCalibrations(OTHER, ROOT, "triage")).toEqual([]);
        expect(await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage")).toHaveLength(1);
      });

      it("keeps each owner's failure-type vocabulary, even for the same name", async () => {
        const ours = await seededRun();
        const theirs = await seededRun({}, OTHER);
        await store.upsertEvalResult(LOCAL_OWNER, result(ours.evalRunId, "a"));
        await store.upsertEvalResult(OTHER, result(theirs.evalRunId, "a"));
        await store.putEvalReview(LOCAL_OWNER, ours.evalRunId, "a", 0, { tags: ["Tone"] });
        await store.putEvalReview(OTHER, theirs.evalRunId, "a", 0, { tags: ["tone", "Length"] });
        expect(await store.listFailureTypes(LOCAL_OWNER, ROOT, "triage")).toEqual(["Tone"]);
        expect((await store.listFailureTypes(OTHER, ROOT, "triage")).sort()).toEqual(["Length", "tone"]);
        expect((await store.getEvalReviews(LOCAL_OWNER, ours.evalRunId))[0]?.tags).toEqual(["Tone"]);
      });

      it("lists every owner that holds an eval run", async () => {
        expect(await store.listEvalOwners()).toEqual([]);
        await store.createEvalRun(OTHER, runInput());
        await store.createEvalRun(LOCAL_OWNER, runInput());
        await store.createEvalRun(LOCAL_OWNER, runInput({ evalId: "other" }));
        expect((await store.listEvalOwners()).map((o) => o.id)).toEqual(["local", "other"]);
        const [only] = (await store.listEvalRuns(OTHER, { limit: 10 })).items;
        await store.deleteEvalRun(OTHER, only!.evalRunId);
        expect((await store.listEvalOwners()).map((o) => o.id)).toEqual(["local"]);
      });
    });
  });
}
