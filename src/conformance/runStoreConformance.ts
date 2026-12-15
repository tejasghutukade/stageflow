import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compilePipelineRevision } from "../catalog/revision.js";
import { catalogPath } from "../config/catalogSource.js";
import { createMemoryCatalogSource } from "../config/memoryCatalogSource.js";
import { LOCAL_OWNER, ownerScope } from "../owner/ownerScope.js";
import {
  latestStageExecution,
  orderStageSnapshots,
  projectFeedbackHistory,
  projectRunDetail,
  projectRunSummary,
  projectStageSnapshot,
} from "../kernel/index.js";
import { linearCompatDagSnapshot } from "../runstore/pipelineDagSnapshot.js";
import type { CreateRunInput, RunDetail, RunStore, RunSummary, StageSnapshot } from "../runstore/port.js";
import { RunSubmissionExistsError } from "../runstore/submission.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { FeedbackLoopConfig } from "../types/pipeline.js";

export type RunStoreFixture = {
  store: RunStore;
  dispose?: () => Promise<void>;
};

/**
 * Behaviour every `RunStore` keeps. Its eval rows (`evals`) are covered by the
 * `EvalStorePort` suite, its function rows (`functions`) by the
 * `FunctionStorePort` suite, the artifact index methods by the
 * `ArtifactStorePort` suite, and `snapshotInto` is SQLite-only.
 *
 * Where `SqliteRunStore` behaviour is implicit, the suite pins it:
 * - a run starts `running` unless the input names a status; `engine` defaults to `current`;
 * - `finished_at` is stamped on the first terminal status, kept on a second one and cleared when the run leaves a terminal status;
 * - string ids sort by byte value (SQLite's BINARY collation), so `B` sorts before `a` and `-` before `_`;
 * - concurrent `createRun` calls with one dispatch key create one run;
 * - lists ordered by `created_at` sort newest first (`listRuns`, `listRunOverviewRows`) or oldest first (`listRunStatRows`, loops, fork generations); the suite never relies on ties;
 * - `readEnvelope` without an attempt reads the latest attempt's envelope, else the stage's last written one;
 * - stage event `at` is stamped by the store, and any `at` on the input is dropped;
 * - a run with no DAG snapshot lists the stages it has rows for, in stage id order;
 * - verification checks keep the order they were first written, and an upsert keeps earlier timestamps and evidence it does not replace;
 * - `readRun` and `listRuns` equal the `stageflow/kernel` run projection of the store's own rows (artifact names aside, which a store lists from its workspace).
 */
export function defineRunStoreConformance(
  name: string,
  make: () => RunStoreFixture | Promise<RunStoreFixture>,
): void {
  describe(`RunStore conformance: ${name}`, () => {
    let fixture: RunStoreFixture;
    let store: RunStore;

    beforeEach(async () => {
      fixture = await make();
      store = fixture.store;
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    const create = (overrides: Partial<CreateRunInput> = {}) =>
      store.createRun({
        pipelineId: "p",
        taskYaml: "id: t\n",
        catalogRevision: null,
        owner: LOCAL_OWNER,
        ...overrides,
      });

    describe("runs", () => {
      it("creates a run and reads back what was stored", async () => {
        const { runId, workspaceDir, created } = await create({
          runId: "r1",
          taskId: "t",
          gitSha: "abc",
          repository: "acme/app",
          ref: "main",
          callerId: "caller-1",
          runManifest: { a: 1 },
          skipGates: true,
          pipelineDag: linearCompatDagSnapshot(["a", "b"]),
        });
        expect(runId).toBe("r1");
        expect(created).toBeUndefined();
        expect(workspaceDir).toBe(store.getWorkspaceDir("r1"));

        const meta = await store.readRunMeta("r1");
        expect(meta).toMatchObject({
          run_id: "r1",
          pipeline_id: "p",
          task_id: "t",
          status: "running",
          git_sha: "abc",
          repository: "acme/app",
          ref: "main",
          caller_id: "caller-1",
          run_manifest: { a: 1 },
          skip_gates: true,
          engine: "current",
          ownerScope: LOCAL_OWNER.id,
        });
        expect(meta.pipeline_dag?.stage_ids).toEqual(["a", "b"]);
        expect(meta.created_at).toBe(meta.updated_at);
        expect(meta.finished_at).toBeUndefined();
        expect(meta.catalog_revision).toBeUndefined();
        expect(meta.origin).toBeUndefined();
        expect(await store.readTaskYaml("r1")).toBe("id: t\n");
        expect(await store.readPipelineBody("r1")).toBeNull();
      });

      it("reads back every stored run field", async () => {
        const dag = linearCompatDagSnapshot(["a"]);
        await create({
          runId: "full",
          pipelineId: "pipe",
          taskYaml: "id: task\n",
          taskId: "task",
          checkoutRoot: "/co",
          gitSha: "sha1",
          ciPrUrl: "https://ci/pr/1",
          ciJobUrl: "https://ci/job/1",
          pipelineDag: dag,
          pipelinePath: "/cat/pipe.pipeline.yaml",
          taskPath: "/cat/task.task.yaml",
          projectRoot: "/proj",
          catalogRevision: "sha256:rev",
          repository: "acme/app",
          ref: "main",
          resolvedSha: "sha2",
          runBranch: "sf/full",
          gitAuthorName: "Ada",
          gitAuthorEmail: "ada@example.com",
          status: "queued",
          pipelineSource: "path",
          callerId: "caller",
          origin: "cli",
          engine: "next",
          runManifest: { m: 1 },
          skipGates: false,
        });
        const meta = await store.readRunMeta("full");
        expect(meta).toEqual({
          run_id: "full",
          pipeline_id: "pipe",
          created_at: meta.created_at,
          updated_at: meta.created_at,
          status: "queued",
          task_id: "task",
          checkout_root: "/co",
          git_sha: "sha1",
          ci_pr_url: "https://ci/pr/1",
          ci_job_url: "https://ci/job/1",
          pipeline_dag: dag,
          pipeline_path: path.resolve("/cat/pipe.pipeline.yaml"),
          task_path: path.resolve("/cat/task.task.yaml"),
          project_root: path.resolve("/proj"),
          catalog_revision: "sha256:rev",
          repository: "acme/app",
          ref: "main",
          resolved_sha: "sha2",
          run_branch: "sf/full",
          git_author_name: "Ada",
          git_author_email: "ada@example.com",
          pipeline_source: "path",
          caller_id: "caller",
          engine: "next",
          run_manifest: { m: 1 },
          skip_gates: false,
          ownerScope: LOCAL_OWNER.id,
        });
      });

      it("generates a run id when none is given", async () => {
        const a = await create();
        const b = await create();
        expect(a.runId).not.toBe(b.runId);
        expect((await store.readRunMeta(a.runId)).run_id).toBe(a.runId);
      });

      it("keeps the owner and the engine", async () => {
        const other = ownerScope("tenant-b");
        await create({ runId: "mine" });
        await create({ runId: "theirs", owner: other, engine: "next" });
        expect((await store.readRunMeta("mine")).ownerScope).toBe(LOCAL_OWNER.id);
        expect((await store.readRunMeta("mine")).engine).toBe("current");
        expect((await store.readRunMeta("theirs")).ownerScope).toBe("tenant-b");
        expect((await store.readRunMeta("theirs")).engine).toBe("next");
      });

      it("pins the catalog revision hash", async () => {
        await create({ runId: "pinned", catalogRevision: "sha256:abc", pipelinePath: "/cat/p.pipeline.yaml" });
        await create({ runId: "inline", inlinePipeline: { id: "p", stages: [] } as never });
        expect((await store.readRunMeta("pinned")).catalog_revision).toBe("sha256:abc");
        expect((await store.readRun("pinned")).catalog_revision).toBe("sha256:abc");
        expect((await store.readRun("inline")).catalog_revision).toBeNull();
      });

      it("stores an inline pipeline body and marks the source inline", async () => {
        await create({ runId: "r1", inlinePipeline: { id: "p", stages: [] } as never });
        const meta = await store.readRunMeta("r1");
        expect(meta.pipeline_source).toBe("inline");
        expect(meta.inline_pipeline).toEqual({ id: "p", stages: [] });
        expect(JSON.parse((await store.readPipelineBody("r1"))!)).toEqual({ id: "p", stages: [] });
      });

      it("keeps revisions per owner", async () => {
        const source = createMemoryCatalogSource({
          "p.pipeline.yaml": "id: p\nmodel: fake/x\nstages:\n  - id: s\n    system_prompt: hi\n",
        });
        const outcome = await compilePipelineRevision(source, catalogPath("p.pipeline.yaml"), { requireIo: false });
        if (!outcome.ok) throw new Error(JSON.stringify(outcome.issues));
        const { revision, sources } = outcome.value;
        await store.revisions.putPipelineRevision(LOCAL_OWNER, revision, sources);
        expect((await store.revisions.getPipelineRevision(LOCAL_OWNER, revision.hash))?.revision.hash).toBe(
          revision.hash,
        );
        expect(await store.revisions.getPipelineRevision(ownerScope("tenant-b"), revision.hash)).toBeUndefined();
      });

      it("returns the existing run for a dispatch key", async () => {
        const first = await create({ runId: "r1", dispatchKey: "k1" });
        const again = await create({ runId: "r2", dispatchKey: "k1" });
        expect(first.created).toBe(true);
        expect(again).toMatchObject({ runId: "r1", created: false });
        expect(await store.findRunByDispatchKey?.("k1")).toMatchObject({ runId: "r1", created: false });
        expect(await store.findRunByDispatchKey?.("missing")).toBeUndefined();
        await expect(store.readRunMeta("r2")).rejects.toThrow("Run not found: r2");
      });

      it("creates one run when two calls race on a dispatch key", async () => {
        const results = await Promise.all([
          create({ runId: "a", dispatchKey: "k" }),
          create({ runId: "b", dispatchKey: "k" }),
        ]);
        expect(new Set(results.map((r) => r.runId)).size).toBe(1);
        expect(results.map((r) => r.created).sort()).toEqual([false, true]);
        expect((await store.listRuns()).map((r) => r.run_id)).toEqual([results[0]!.runId]);
      });

      it("records a submission and rejects a second run for the same key", async () => {
        await create({ runId: "r1", submission: { key: "s1", requestHash: "h1" } });
        expect(await store.getRunBySubmission("s1")).toEqual({ key: "s1", requestHash: "h1", runId: "r1" });
        expect(await store.getRunBySubmission("nope")).toBeNull();
        const error = await create({ runId: "r2", submission: { key: "s1", requestHash: "h2" } }).catch((e) => e);
        expect(error).toBeInstanceOf(RunSubmissionExistsError);
        expect((error as RunSubmissionExistsError).submission).toEqual({ key: "s1", requestHash: "h1", runId: "r1" });
      });

      it("throws Run not found for reads and writes on a missing run", async () => {
        await expect(store.readRunMeta("nope")).rejects.toThrow("Run not found: nope");
        await expect(store.readRun("nope")).rejects.toThrow("Run not found: nope");
        await expect(store.readTaskYaml("nope")).rejects.toThrow("Run not found");
        await expect(store.updateRunStatus("nope", "failed")).rejects.toThrow("Run not found");
        await expect(store.tryUpdateRunStatus("nope", "failed", "running")).rejects.toThrow("Run not found");
        await expect(store.setCancelReason("nope", "x")).rejects.toThrow("Run not found");
        await expect(store.setRunDiskUsage("nope", 1, "2026-01-01T00:00:00.000Z")).rejects.toThrow("Run not found");
        await expect(store.setSlimmedAt("nope", "2026-01-01T00:00:00.000Z")).rejects.toThrow("Run not found");
        await expect(store.updateRunManifest("nope", {})).rejects.toThrow("Run not found");
        await expect(store.updatePipelineDag("nope", linearCompatDagSnapshot(["a"]))).rejects.toThrow("Run not found");
        await expect(store.patchRunWorkspaceBinding("nope", { ref: "x" })).rejects.toThrow("Run not found");
        await expect(store.createStageExecution("nope", "a")).rejects.toThrow("Run not found");
        await expect(store.deleteRun("nope")).rejects.toThrow("Run not found: nope");
        expect(await store.readRunIdentity("nope")).toBeUndefined();
        expect(await store.readRunOrigin("nope")).toBeNull();
      });
    });

    describe("status", () => {
      it("stamps finished_at on the first terminal status and keeps it", async () => {
        await create({ runId: "r1" });
        await store.updateRunStatus("r1", "succeeded");
        const first = (await store.readRunMeta("r1")).finished_at;
        expect(first).toBeDefined();
        await tick();
        await store.updateRunStatus("r1", "failed");
        const meta = await store.readRunMeta("r1");
        expect(meta.status).toBe("failed");
        expect(meta.finished_at).toBe(first);
      });

      it("clears finished_at when the run leaves a terminal status", async () => {
        await create({ runId: "r1" });
        await store.updateRunStatus("r1", "cancelled");
        await store.updateRunStatus("r1", "queued");
        const meta = await store.readRunMeta("r1");
        expect(meta.status).toBe("queued");
        expect(meta.finished_at).toBeUndefined();
      });

      it("moves updated_at forward on a status change", async () => {
        await create({ runId: "r1" });
        const before = (await store.readRunMeta("r1")).updated_at!;
        await tick();
        await store.updateRunStatus("r1", "queued");
        expect((await store.readRunMeta("r1")).updated_at! > before).toBe(true);
      });

      it("changes status only from the expected status", async () => {
        await create({ runId: "r1", status: "queued" });
        expect(await store.tryUpdateRunStatus("r1", "running", "created")).toBe(false);
        expect((await store.readRunMeta("r1")).status).toBe("queued");
        expect(await store.tryUpdateRunStatus("r1", "running", "queued")).toBe(true);
        expect((await store.readRunMeta("r1")).status).toBe("running");
        expect(await store.tryUpdateRunStatus("r1", "succeeded", "running")).toBe(true);
        expect((await store.readRunMeta("r1")).finished_at).toBeDefined();
      });

      it("reads identity and the raw origin", async () => {
        await create({ runId: "r1", origin: "ui", projectRoot: "/work/proj" });
        await store.updateRunStatus("r1", "failed");
        const identity = await store.readRunIdentity("r1");
        expect(identity).toMatchObject({
          pipelineId: "p",
          projectRoot: path.resolve("/work/proj"),
          status: "failed",
          origin: "ui",
        });
        expect(identity?.finishedAt).toBe((await store.readRunMeta("r1")).finished_at);
        expect(await store.readRunOrigin("r1")).toBe("ui");
        expect((await store.readRunMeta("r1")).origin).toBeUndefined();
      });

      it("surfaces only the eval origin on run meta", async () => {
        await create({ runId: "e1", origin: "eval" });
        expect((await store.readRunMeta("e1")).origin).toBe("eval");
        expect((await store.readRunIdentity("e1"))?.origin).toBe("eval");
      });
    });

    describe("run fields", () => {
      it("patches the workspace binding", async () => {
        await create({ runId: "r1" });
        await store.patchRunWorkspaceBinding("r1", { checkoutRoot: "/co", resolvedSha: "sha" });
        expect((await store.readRun("r1")).binding).toEqual({ kind: "checkout", resolved_sha: "sha", checkout_root: "/co" });
        await store.patchRunWorkspaceBinding("r1", { repository: "acme/app", ref: "main", runBranch: "sf/r1" });
        expect((await store.readRun("r1")).binding).toEqual({
          kind: "repository",
          repository: "acme/app",
          ref: "main",
          resolved_sha: "sha",
          run_branch: "sf/r1",
          checkout_root: "/co",
        });
      });

      it("treats an empty binding patch as a no-op", async () => {
        await expect(store.patchRunWorkspaceBinding("nope", {})).resolves.toBeUndefined();
      });

      it("appends config origins without duplicates", async () => {
        await create({ runId: "r1" });
        await store.appendConfigOrigins("r1", [
          { name: "mcp", origin: "catalog", path: "/a" },
          { name: "mcp", origin: "catalog", path: "/a" },
        ]);
        await store.appendConfigOrigins("r1", [
          { name: "mcp", origin: "catalog", path: "/a" },
          { name: "skill", origin: "workspace" },
        ]);
        await store.appendConfigOrigins("r1", []);
        expect((await store.readRunMeta("r1")).config_origins).toEqual([
          { name: "mcp", origin: "catalog", path: "/a" },
          { name: "skill", origin: "workspace" },
        ]);
      });

      it("replaces and clears the run manifest", async () => {
        await create({ runId: "r1" });
        await store.updateRunManifest("r1", { v: 2 });
        expect((await store.readRunMeta("r1")).run_manifest).toEqual({ v: 2 });
        await store.updateRunManifest("r1", null);
        expect((await store.readRunMeta("r1")).run_manifest).toBeUndefined();
      });

      it("replaces the pipeline DAG snapshot", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a"]) });
        await store.updatePipelineDag("r1", linearCompatDagSnapshot(["a", "b"]));
        expect((await store.readRunMeta("r1")).pipeline_dag?.stage_ids).toEqual(["a", "b"]);
        expect((await store.readRun("r1")).stages.map((s) => s.stage_id)).toEqual(["a", "b"]);
      });

      it("returns copies, not live rows", async () => {
        await create({ runId: "r1", runManifest: { v: 1 } });
        const meta = await store.readRunMeta("r1");
        (meta.run_manifest as { v: number }).v = 99;
        expect((await store.readRunMeta("r1")).run_manifest).toEqual({ v: 1 });
      });
    });

    describe("stages and attempts", () => {
      beforeEach(async () => {
        await create({ runId: "r1" });
      });

      it("numbers attempts from 1 per stage", async () => {
        const first = await store.createStageExecution("r1", "a");
        expect(first).toEqual({
          run_id: "r1",
          stage_id: "a",
          attempt: 1,
          status: "pending",
          verification_outcome: "not_run",
          envelope: null,
          auto_resume_count: 0,
        });
        expect((await store.createStageExecution("r1", "a")).attempt).toBe(2);
        expect((await store.createStageExecution("r1", "b")).attempt).toBe(1);
        expect(await store.countStageAttempts("r1", "a")).toBe(2);
        expect(await store.countStageAttempts("r1", "zzz")).toBe(0);
        expect((await store.listStageExecutions("r1", "a")).map((e) => e.attempt)).toEqual([1, 2]);
        expect((await store.getLatestStageExecution("r1", "a"))?.attempt).toBe(2);
        expect(await store.getLatestStageExecution("r1", "zzz")).toBeNull();
        expect(await store.listStageExecutions("r1", "zzz")).toEqual([]);
      });

      it("patches an attempt: status, outcome, times, usage, cost and route", async () => {
        await store.createStageExecution("r1", "a");
        const usage = {
          costUsd: 0.5,
          models: {
            "m/x": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0.5 },
          },
        };
        await store.updateStageExecution("r1", "a", 1, {
          status: "succeeded",
          verification_outcome: "passed",
          started_at: "2026-01-01T00:00:00.000Z",
          finished_at: "2026-01-01T00:01:00.000Z",
          cost_usd: 0.5,
          usage,
          auto_resume_count: 2,
          function_route: { status: "selected", nextStageIds: ["b"] },
        });
        expect(await store.getStageExecution("r1", "a", 1)).toEqual({
          run_id: "r1",
          stage_id: "a",
          attempt: 1,
          status: "succeeded",
          verification_outcome: "passed",
          started_at: "2026-01-01T00:00:00.000Z",
          finished_at: "2026-01-01T00:01:00.000Z",
          envelope: null,
          cost_usd: 0.5,
          usage,
          auto_resume_count: 2,
          function_route: { status: "selected", nextStageIds: ["b"] },
        });
        await store.updateStageExecution("r1", "a", 1, { function_route: null });
        expect((await store.getStageExecution("r1", "a", 1)).function_route).toBeUndefined();
      });

      it("throws when the attempt does not exist", async () => {
        await expect(store.getStageExecution("r1", "a", 1)).rejects.toThrow("Stage execution not found: r1/a attempt 1");
        await expect(store.updateStageExecution("r1", "a", 1, { status: "running" })).rejects.toThrow(
          "Stage execution not found",
        );
      });

      it("lists the latest attempt of each stage that is interrupted", async () => {
        await create({ runId: "r0" });
        await store.createStageExecution("r1", "a");
        await store.updateStageExecution("r1", "a", 1, { status: "interrupted" });
        await store.createStageExecution("r1", "a");
        await store.updateStageExecution("r1", "a", 2, { status: "running" });
        await store.createStageExecution("r1", "c");
        await store.updateStageExecution("r1", "c", 1, { status: "interrupted" });
        await store.createStageExecution("r1", "b");
        await store.updateStageExecution("r1", "b", 1, { status: "interrupted" });
        await store.createStageExecution("r0", "z");
        await store.updateStageExecution("r0", "z", 1, { status: "interrupted" });
        const rows = await store.listInterruptedStageExecutions();
        expect(rows.map((e) => `${e.run_id}/${e.stage_id}/${e.attempt}`)).toEqual(["r0/z/1", "r1/b/1", "r1/c/1"]);
      });

      it("orders stage ids by byte value, not locale", async () => {
        for (const stageId of ["unit_tests", "unit-lint", "Build"]) {
          await store.createStageExecution("r1", stageId);
          await store.updateStageExecution("r1", stageId, 1, { status: "interrupted" });
        }
        expect((await store.listInterruptedStageExecutions()).map((e) => e.stage_id)).toEqual([
          "Build",
          "unit-lint",
          "unit_tests",
        ]);
      });

      it("writes envelopes per attempt and reads the latest", async () => {
        await store.createStageExecution("r1", "a");
        await store.createStageExecution("r1", "a");
        await store.writeEnvelope("r1", "a", envelope("one"), { attempt: 1 });
        // The latest attempt has none yet: fall back to the stage's last written envelope.
        expect((await store.readEnvelope("r1", "a")).summary).toBe("one");
        await expect(store.readEnvelope("r1", "a", 2)).rejects.toThrow("Envelope not found: r1/a");
        await store.writeEnvelope("r1", "a", envelope("two"), { attempt: 2 });
        expect((await store.readEnvelope("r1", "a")).summary).toBe("two");
        expect((await store.readEnvelope("r1", "a", 1)).summary).toBe("one");
        expect((await store.getStageExecution("r1", "a", 2)).envelope?.summary).toBe("two");
        await expect(store.readEnvelope("r1", "b")).rejects.toThrow("Envelope not found: r1/b");
      });

      it("appends stage events per attempt with a store timestamp", async () => {
        await store.appendStageEvent("r1", "a", { event: "started" });
        await store.appendStageEvent("r1", "a", { event: "failed", reason: "boom", at: "1999" } as never);
        await store.appendStageEvent("r1", "a", { event: "started" }, { attempt: 2 });
        const all = await store.listStageEvents("r1", "a");
        expect(all.map((e) => e.event)).toEqual(["started", "failed", "started"]);
        expect(all[1]).toMatchObject({ event: "failed", reason: "boom" });
        for (const e of all) expect(e.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect((await store.listStageEvents("r1", "a", 2)).map((e) => e.event)).toEqual(["started"]);
        expect(await store.listStageEvents("r1", "zzz")).toEqual([]);
        await expect(store.appendStageEvent("nope", "a", { event: "started" })).rejects.toThrow("Run not found");
      });

      it("records verification checks per attempt in write order", async () => {
        await store.createStageExecution("r1", "a");
        await store.createStageExecution("r1", "a");
        await store.upsertVerificationCheckResult("r1", "a", { check_id: "c2", check_type: "command", status: "running", started_at: "t0", evidence: { n: 1 } });
        await store.upsertVerificationCheckResult("r1", "a", { check_id: "c1", check_type: "command", status: "pending" }, { attempt: 2 });
        await store.upsertVerificationCheckResult("r1", "a", { check_id: "c1", check_type: "command", status: "passed" });
        await store.upsertVerificationCheckResult("r1", "a", { check_id: "c2", check_type: "command", status: "failed", finished_at: "t1" });
        const attempt1 = await store.listVerificationCheckResults("r1", "a", 1);
        expect(attempt1).toEqual([
          { run_id: "r1", stage_id: "a", attempt: 1, check_id: "c2", check_type: "command", status: "failed", started_at: "t0", finished_at: "t1", evidence: { n: 1 } },
          { run_id: "r1", stage_id: "a", attempt: 1, check_id: "c1", check_type: "command", status: "passed" },
        ]);
        const all = await store.listVerificationCheckResults("r1", "a");
        expect(all.map((c) => `${c.attempt}:${c.check_id}`)).toEqual(["1:c2", "1:c1", "2:c1"]);
        await expect(
          store.upsertVerificationCheckResult("r1", "a", { check_id: "x", check_type: "command", status: "pending" }, { attempt: 9 }),
        ).rejects.toThrow("Stage execution not found");
      });
    });

    describe("run detail and gates", () => {
      it("projects stages from the DAG with status from the latest attempt's events", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b"]) });
        await store.createStageExecution("r1", "a");
        await store.appendStageEvent("r1", "a", { event: "started" });
        await store.appendStageEvent("r1", "a", { event: "failed", reason: "x" });
        await store.updateStageExecution("r1", "a", 1, { cost_usd: 1 });
        await store.createStageExecution("r1", "a");
        await store.appendStageEvent("r1", "a", { event: "started" }, { attempt: 2 });
        await store.appendStageEvent("r1", "a", { event: "succeeded" }, { attempt: 2 });
        await store.updateStageExecution("r1", "a", 2, { cost_usd: 2 });
        await store.writeEnvelope("r1", "a", envelope("done"), { attempt: 2 });

        const detail = await store.readRun("r1");
        expect(detail.task_yaml).toBe("id: t\n");
        expect(detail.stages.map((s) => [s.stage_id, s.status])).toEqual([
          ["a", "succeeded"],
          ["b", "pending"],
        ]);
        const a = detail.stages[0]!;
        expect(a.attempt_count).toBe(2);
        expect(a.cost_usd).toBe(3);
        expect(a.envelope?.summary).toBe("done");
        expect(a.events.map((e) => e.event)).toEqual(["started", "succeeded"]);
        expect(a.artifacts).toEqual([]);
        expect(detail.total_cost_usd).toBe(3);
        expect(detail.pipeline_track.nodes.map((n) => n.stage_id)).toEqual(["a", "b"]);
        expect(detail.feedback_loops).toEqual([]);
      });

      it("lists the stages it has rows for, by id, when there is no DAG", async () => {
        await create({ runId: "r1" });
        await store.appendStageEvent("r1", "b", { event: "started" });
        await store.ensureStageWorkspace("r1", "a");
        await store.createStageExecution("r1", "c");
        expect((await store.readRun("r1")).stages.map((s) => s.stage_id)).toEqual(["a", "b"]);
      });

      it("opens a gate on an operator prompt and closes it on the answer", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a"]) });
        await store.createStageExecution("r1", "a");
        await store.appendStageEvent("r1", "a", { event: "started" });
        await store.appendStageEvent("r1", "a", {
          event: "operator_prompt",
          prompt: { kind: "free_text", message: "Which env?", id: "q1" },
        });
        await store.appendStageEvent("r1", "a", { event: "waiting_for_input" });

        const waiting = await store.readRun("r1");
        expect(waiting.stages[0]?.status).toBe("waiting_for_input");
        expect(waiting.stages[0]?.pending_prompt).toMatchObject({ kind: "free_text", id: "q1" });
        const [summary] = await store.listRuns();
        expect(summary).toMatchObject({ run_id: "r1", waiting_stage_id: "a", waiting_prompt_id: "q1" });

        await store.appendStageEvent("r1", "a", {
          event: "operator_answer",
          promptId: "q1",
          answer: { promptId: "q1", kind: "free_text", text: "prod" },
        });
        await store.appendStageEvent("r1", "a", { event: "resumed" });
        const answered = await store.readRun("r1");
        expect(answered.stages[0]?.status).toBe("running");
        expect(answered.stages[0]?.pending_prompt).toBeUndefined();
        const [after] = await store.listRuns();
        expect(after?.waiting_stage_id).toBeUndefined();
      });
    });

    describe("run projection", () => {
      const policy: FeedbackLoopConfig = {
        target: "a",
        max_replays: 2,
        on_max_replays: "wait_for_human",
        replay_session: "resume",
      };

      /** Build the run's detail and summary from its rows with the kernel projection only. */
      async function projectFromRows(runId: string, actual: RunDetail): Promise<{ detail: RunDetail; summary: RunSummary }> {
        const meta = await store.readRunMeta(runId);
        const dagIds = meta.pipeline_dag?.stage_ids;
        const ids = dagIds?.length ? dagIds : actual.stages.map((s) => s.stage_id);
        const artifactsOf = new Map(actual.stages.map((s) => [s.stage_id, s.artifacts]));
        const snapshots: StageSnapshot[] = [];
        for (const stageId of ids) {
          const executions = await store.listStageExecutions(runId, stageId);
          const latest = latestStageExecution(executions);
          const events = await store.listStageEvents(runId, stageId, latest?.attempt);
          const envelope = latest?.envelope ?? (await store.readEnvelope(runId, stageId).catch(() => null));
          snapshots.push(
            projectStageSnapshot({ stageId, executions, events, envelope, artifacts: artifactsOf.get(stageId) ?? [] }),
          );
        }
        const stages = dagIds?.length ? orderStageSnapshots(dagIds, snapshots) : snapshots;
        const loops = await store.listFeedbackLoops(runId);
        const replays = (await Promise.all(loops.map((l) => store.listFeedbackReplays(runId, l.loop_id)))).flat();
        const stagePasses = (
          await Promise.all(replays.map((r) => store.listFeedbackReplayStagePasses(runId, r.replay_id)))
        ).flat();
        const feedback = projectFeedbackHistory({
          loops,
          replays,
          stagePasses,
          forkGenerations: await store.listForkGenerations(runId),
        });
        return {
          detail: projectRunDetail(meta, stages, await store.readTaskYaml(runId), meta.pipeline_dag ?? null, feedback),
          summary: projectRunSummary(meta, stages, { active_feedback_loop: feedback.active_feedback_loop }),
        };
      }

      it("reads and lists runs as the kernel projection of their rows", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b", "c"]), checkoutRoot: "/co" });
        await store.createStageExecution("r1", "a");
        await store.appendStageEvent("r1", "a", { event: "started" });
        await store.appendStageEvent("r1", "a", { event: "failed", reason: "x" });
        await store.updateStageExecution("r1", "a", 1, { cost_usd: 1 });
        await store.createStageExecution("r1", "a");
        await store.appendStageEvent("r1", "a", { event: "started" }, { attempt: 2 });
        await store.appendStageEvent("r1", "a", { event: "succeeded" }, { attempt: 2 });
        await store.updateStageExecution("r1", "a", 2, { cost_usd: 2 });
        await store.writeEnvelope("r1", "a", envelope("done"), { attempt: 2 });
        await store.createStageExecution("r1", "b");
        await store.appendStageEvent("r1", "b", { event: "started" });
        await store.appendStageEvent("r1", "b", {
          event: "operator_prompt",
          prompt: { kind: "free_text", message: "Which env?", id: "q1" },
        });
        await store.appendStageEvent("r1", "b", { event: "waiting_for_input" });
        await store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await store.createFeedbackReplay("r1", {
          replay_id: "R1",
          loop_id: "L1",
          source_stage_id: "b",
          source_attempt: 1,
          target_stage_id: "a",
          replay_number: 1,
          max_replays: 2,
          replay_session: "resume",
          route_stage_ids: ["a", "b"],
          feedback_envelope: envelope("fix it"),
        });
        await store.createFeedbackReplayStagePass("r1", { replay_id: "R1", stage_id: "b", stage_attempt: 2, session_mode: "resume" });
        await store.createFeedbackReplayStagePass("r1", { replay_id: "R1", stage_id: "a", stage_attempt: 2, session_mode: "resume" });
        await store.createForkGeneration("r1", { generation_id: "G1", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: ["a#1"] });
        await tick();
        await store.createForkGeneration("r1", { generation_id: "G2", replay_id: "R1", fork_parent_stage_id: "a", generation_number: 2, clone_stage_ids: ["a#2"] });
        await store.updateFeedbackLoop("r1", "L1", { state: "waiting_for_human" });
        await tick();
        await create({ runId: "r2" });
        await store.appendStageEvent("r2", "y", { event: "started" });
        await store.appendStageEvent("r2", "x", { event: "started" });
        await store.appendStageEvent("r2", "x", { event: "succeeded" });
        await store.updateRunStatus("r2", "succeeded");

        const listed = await store.listRuns();
        for (const runId of ["r1", "r2"]) {
          const actual = await store.readRun(runId);
          const projected = await projectFromRows(runId, actual);
          expect(actual).toEqual(projected.detail);
          expect(listed.find((s) => s.run_id === runId)).toEqual(projected.summary);
        }
        const r1 = await store.readRun("r1");
        expect(r1.feedback_loops[0]?.replays[0]?.stage_passes.map((p) => p.stage_id)).toEqual(["a", "b"]);
        expect(r1.active_feedback_loop?.loop_id).toBe("L1");
      });
    });

    describe("lists", () => {
      it("lists runs newest first with filters", async () => {
        await create({ runId: "r1", pipelineId: "p1", callerId: "c1" });
        await tick();
        await create({ runId: "r2", pipelineId: "p2", pipelinePath: "/cat/p2.pipeline.yaml" });
        await tick();
        await create({ runId: "r3", pipelineId: "p1", origin: "eval" });
        await store.updateRunStatus("r2", "failed");

        expect((await store.listRuns()).map((r) => r.run_id)).toEqual(["r2", "r1"]);
        expect((await store.listRuns({ origin: "any" })).map((r) => r.run_id)).toEqual(["r3", "r2", "r1"]);
        expect((await store.listRuns({ origin: "eval" })).map((r) => r.run_id)).toEqual(["r3"]);
        expect((await store.listRuns({ status: "failed" })).map((r) => r.run_id)).toEqual(["r2"]);
        expect((await store.listRuns({ pipeline: "p1" })).map((r) => r.run_id)).toEqual(["r1"]);
        expect((await store.listRuns({ pipeline: " /cat/p2.pipeline.yaml " })).map((r) => r.run_id)).toEqual(["r2"]);
        expect((await store.listRuns({ caller_id: "c1" })).map((r) => r.run_id)).toEqual(["r1"]);
        const since = (await store.readRunMeta("r2")).created_at;
        expect((await store.listRuns({ since, origin: "any" })).map((r) => r.run_id)).toEqual(["r3", "r2"]);
      });

      it("lists only the given owner's runs", async () => {
        const other = ownerScope("tenant-b");
        await create({ runId: "mine" });
        await tick();
        await create({ runId: "theirs", owner: other });
        expect((await store.listRuns()).map((r) => r.run_id)).toEqual(["theirs", "mine"]);
        expect((await store.listRuns({ owner: LOCAL_OWNER })).map((r) => r.run_id)).toEqual(["mine"]);
        expect((await store.listRuns({ owner: other })).map((r) => r.run_id)).toEqual(["theirs"]);
        expect(await store.listRuns({ owner: ownerScope("nobody") })).toEqual([]);
      });

      it("summarises a run with compact stages and binding", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b"]), checkoutRoot: "/co" });
        await store.createStageExecution("r1", "a");
        await store.updateStageExecution("r1", "a", 1, { cost_usd: 0.25 });
        await store.appendStageEvent("r1", "a", { event: "started" });
        await store.setCancelReason("r1", "operator");
        const [summary] = await store.listRuns();
        expect(summary).toMatchObject({
          run_id: "r1",
          pipeline_id: "p",
          status: "running",
          binding: { kind: "checkout" },
          total_cost_usd: 0.25,
          cancel_reason: "operator",
        });
        expect(summary?.stages.map((s) => [s.id, s.status, s.attempt_count])).toEqual([
          ["a", "running", 1],
          ["b", "pending", 1],
        ]);
      });

      it("returns stat rows oldest first inside an inclusive window, without eval runs", async () => {
        await create({ runId: "r1", pipelineId: "p1" });
        await tick();
        await create({ runId: "r2", pipelineId: "p2" });
        await tick();
        await create({ runId: "r3", pipelineId: "p1", origin: "eval" });
        await store.updateRunStatus("r2", "succeeded");
        const first = (await store.readRunMeta("r1")).created_at;
        const second = (await store.readRunMeta("r2")).created_at;
        expect(await store.listRunStatRows({ since: first, until: second })).toEqual([
          { pipeline_id: "p1", status: "running", created_at: first },
          { pipeline_id: "p2", status: "succeeded", created_at: second },
        ]);
        expect(await store.listRunStatRows({ since: first, until: first })).toHaveLength(1);
        expect((await store.listRunStatRows({ since: first, until: "9999", status: "succeeded" })).map((r) => r.pipeline_id)).toEqual(["p2"]);
        expect((await store.listRunStatRows({ since: first, until: "9999", pipeline: "p1" })).map((r) => r.created_at)).toEqual([first]);
      });

      it("returns overview rows newest first with summed attempt cost", async () => {
        await create({ runId: "r1" });
        await tick();
        await create({ runId: "r2" });
        await tick();
        await create({ runId: "r3", origin: "eval" });
        await store.createStageExecution("r1", "a");
        await store.createStageExecution("r1", "a");
        await store.createStageExecution("r1", "b");
        await store.updateStageExecution("r1", "a", 1, { cost_usd: 1 });
        await store.updateStageExecution("r1", "a", 2, { cost_usd: 2 });
        await store.updateStageExecution("r1", "b", 1, { cost_usd: 0.5 });
        await store.updateRunStatus("r1", "succeeded");
        const rows = await store.listRunOverviewRows("2000-01-01T00:00:00.000Z");
        expect(rows.map((r) => r.run_id)).toEqual(["r2", "r1"]);
        expect(rows[1]).toMatchObject({ run_id: "r1", status: "succeeded", cost_usd: 3.5 });
        expect(rows[1]?.finished_at).toBeDefined();
        expect(rows[0]?.cost_usd).toBeUndefined();
        expect(rows[0]?.finished_at).toBeUndefined();
      });
    });

    describe("feedback loops and clones", () => {
      const policy: FeedbackLoopConfig = {
        target: "a",
        max_replays: 2,
        on_max_replays: "wait_for_human",
        replay_session: "resume",
      };

      beforeEach(async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b"]) });
      });

      it("creates, lists and patches loops", async () => {
        const loop = await store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        expect(loop).toMatchObject({ run_id: "r1", loop_id: "L1", state: "active", policy });
        expect(loop.current_replay_id).toBeUndefined();
        await tick();
        await store.createFeedbackLoop("r1", { loop_id: "L0", source_stage_id: "b", source_attempt: 1, policy, state: "completed" });
        expect((await store.listFeedbackLoops("r1")).map((l) => l.loop_id)).toEqual(["L1", "L0"]);
        await expect(
          store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy }),
        ).rejects.toThrow();

        const deferred = { target: "a", feedback_envelope: envelope("again"), source_attempt: 2 };
        expect(await store.updateFeedbackLoop("r1", "L1", { current_replay_id: "R1", current_replay_number: 1, deferred_send_back: deferred })).toBe(true);
        expect(await store.getFeedbackLoop("r1", "L1")).toMatchObject({ current_replay_id: "R1", current_replay_number: 1, deferred_send_back: deferred });
        await store.updateFeedbackLoop("r1", "L1", { deferred_send_back: null });
        expect((await store.getFeedbackLoop("r1", "L1")).deferred_send_back).toBeUndefined();
      });

      it("updates a loop's state only from the expected state", async () => {
        await store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        expect(await store.updateFeedbackLoop("r1", "L1", { state: "completed" }, { expectedState: "waiting_for_human" })).toBe(false);
        expect((await store.getFeedbackLoop("r1", "L1")).state).toBe("active");
        expect(await store.updateFeedbackLoop("r1", "L1", { state: "waiting_for_human" }, { expectedState: "active" })).toBe(true);
        expect((await store.getFeedbackLoop("r1", "L1")).state).toBe("waiting_for_human");
        await expect(store.updateFeedbackLoop("r1", "nope", { state: "completed" }, { expectedState: "active" })).rejects.toThrow("Feedback loop not found: r1/nope");
        await expect(store.updateFeedbackLoop("r1", "nope", { state: "completed" })).rejects.toThrow("Feedback loop not found");
        await expect(store.getFeedbackLoop("r1", "nope")).rejects.toThrow("Feedback loop not found");
        await expect(store.createFeedbackLoop("nope", { loop_id: "L", source_stage_id: "b", source_attempt: 1, policy })).rejects.toThrow("Run not found");
      });

      it("records replays and their stage passes", async () => {
        await store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        const replayInput = {
          loop_id: "L1",
          source_stage_id: "b",
          source_attempt: 1,
          target_stage_id: "a",
          max_replays: 2,
          replay_session: "resume" as const,
          route_stage_ids: ["a", "b"],
          feedback_envelope: envelope("fix it"),
        };
        await store.createFeedbackReplay("r1", { ...replayInput, replay_id: "R2", replay_number: 2 });
        const r1 = await store.createFeedbackReplay("r1", { ...replayInput, replay_id: "R1", replay_number: 1 });
        expect(r1).toMatchObject({ run_id: "r1", replay_id: "R1", status: "scheduled", route_stage_ids: ["a", "b"] });
        expect((await store.listFeedbackReplays("r1", "L1")).map((r) => r.replay_id)).toEqual(["R1", "R2"]);
        await store.updateFeedbackReplay("r1", "R1", { status: "active" });
        expect((await store.getFeedbackReplay("r1", "R1")).status).toBe("active");
        await expect(store.createFeedbackReplay("r1", { ...replayInput, loop_id: "nope", replay_id: "X", replay_number: 3 })).rejects.toThrow("Feedback loop not found");
        await expect(store.updateFeedbackReplay("r1", "nope", { status: "failed" })).rejects.toThrow("Feedback replay not found: r1/nope");
        await expect(store.listFeedbackReplays("r1", "nope")).rejects.toThrow("Feedback loop not found");

        await store.createFeedbackReplayStagePass("r1", { replay_id: "R1", stage_id: "b", stage_attempt: 2, session_mode: "resume" });
        const pass = await store.createFeedbackReplayStagePass("r1", {
          replay_id: "R1",
          stage_id: "a",
          stage_attempt: 2,
          session_origin_attempt: 1,
          session_mode: "resume",
        });
        expect(pass).toEqual({ run_id: "r1", replay_id: "R1", stage_id: "a", stage_attempt: 2, session_origin_attempt: 1, session_mode: "resume", status: "pending" });
        expect((await store.listFeedbackReplayStagePasses("r1", "R1")).map((p) => p.stage_id)).toEqual(["a", "b"]);
        await store.createFeedbackReplayStagePass("r1", { replay_id: "R1", stage_id: "B_2", stage_attempt: 2, session_mode: "resume" });
        await store.createFeedbackReplayStagePass("r1", { replay_id: "R1", stage_id: "B-1", stage_attempt: 2, session_mode: "resume" });
        expect((await store.listFeedbackReplayStagePasses("r1", "R1")).map((p) => p.stage_id)).toEqual(["B-1", "B_2", "a", "b"]);
        await store.updateFeedbackReplayStagePass("r1", "R1", "a", { status: "succeeded", started_at: "t0", finished_at: "t1", emitted_envelope: envelope("ok") });
        expect((await store.listFeedbackReplayStagePasses("r1", "R1")).find((p) => p.stage_id === "a")).toMatchObject({ status: "succeeded", started_at: "t0", finished_at: "t1", emitted_envelope: { summary: "ok" } });
        await store.updateFeedbackReplayStagePass("r1", "R1", "a", { finished_at: null, emitted_envelope: null });
        const cleared = (await store.listFeedbackReplayStagePasses("r1", "R1")).find((p) => p.stage_id === "a")!;
        expect(cleared.finished_at).toBeUndefined();
        expect(cleared.emitted_envelope).toBeUndefined();
        await expect(store.updateFeedbackReplayStagePass("r1", "R1", "zzz", { status: "failed" })).rejects.toThrow("Feedback replay stage pass not found");
        await expect(store.createFeedbackReplayStagePass("r1", { replay_id: "nope", stage_id: "a", stage_attempt: 1, session_mode: "resume" })).rejects.toThrow("Feedback replay not found");
      });

      it("records fork generations, filtered and oldest first", async () => {
        await store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await store.createFeedbackReplay("r1", {
          replay_id: "R1",
          loop_id: "L1",
          source_stage_id: "b",
          source_attempt: 1,
          target_stage_id: "a",
          replay_number: 1,
          max_replays: 2,
          replay_session: "resume",
          route_stage_ids: ["a"],
          feedback_envelope: envelope("x"),
        });
        const g1 = await store.createForkGeneration("r1", { generation_id: "G1", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: ["a#1", "a#2"] });
        expect(g1).toMatchObject({ run_id: "r1", generation_id: "G1", status: "active", clone_stage_ids: ["a#1", "a#2"] });
        expect(g1.replay_id).toBeUndefined();
        await tick();
        await store.createForkGeneration("r1", { generation_id: "G2", replay_id: "R1", fork_parent_stage_id: "a", generation_number: 2, clone_stage_ids: ["a#3"] });
        await tick();
        await store.createForkGeneration("r1", { generation_id: "G3", fork_parent_stage_id: "b", generation_number: 1, clone_stage_ids: [] });
        expect((await store.listForkGenerations("r1")).map((g) => g.generation_id)).toEqual(["G1", "G2", "G3"]);
        expect((await store.listForkGenerations("r1", { replayId: "R1" })).map((g) => g.generation_id)).toEqual(["G2"]);
        expect((await store.listForkGenerations("r1", { forkParentStageId: "a" })).map((g) => g.generation_id)).toEqual(["G1", "G2"]);
        await store.updateForkGeneration("r1", "G1", { status: "superseded" });
        expect((await store.listForkGenerations("r1"))[0]?.status).toBe("superseded");
        await expect(store.updateForkGeneration("r1", "nope", { status: "completed" })).rejects.toThrow("Fork generation not found: r1/nope");
        await expect(store.createForkGeneration("r1", { generation_id: "G9", replay_id: "nope", fork_parent_stage_id: "a", generation_number: 9, clone_stage_ids: [] })).rejects.toThrow("Feedback replay not found");

        const detail = await store.readRun("r1");
        expect(detail.feedback_loops).toHaveLength(1);
        const history = detail.feedback_loops[0]!;
        expect(history.loop.loop_id).toBe("L1");
        expect(history.fork_generations.map((g) => g.generation_id)).toEqual(["G1", "G3"]);
        expect(history.replays.map((r) => r.replay.replay_id)).toEqual(["R1"]);
        expect(history.replays[0]?.fork_generations.map((g) => g.generation_id)).toEqual(["G2"]);
      });

      it("shows the most recently updated open loop as active", async () => {
        await store.createFeedbackLoop("r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await tick();
        await store.createFeedbackLoop("r1", { loop_id: "L2", source_stage_id: "b", source_attempt: 1, policy });
        await tick();
        await store.createFeedbackLoop("r1", { loop_id: "L3", source_stage_id: "b", source_attempt: 1, policy, state: "completed" });
        await tick();
        await store.updateFeedbackLoop("r1", "L1", { state: "waiting_for_human" });
        expect((await store.readRun("r1")).active_feedback_loop?.loop_id).toBe("L1");
        expect((await store.listRuns())[0]?.active_feedback_loop?.loop_id).toBe("L1");
        await store.updateFeedbackLoop("r1", "L1", { state: "abandoned" });
        await store.updateFeedbackLoop("r1", "L2", { state: "abandoned" });
        expect((await store.readRun("r1")).active_feedback_loop).toBeUndefined();
      });
    });

    describe("delete and retention", () => {
      it("records disk usage, slim time and cancel reason", async () => {
        await create({ runId: "r1" });
        await store.setRunDiskUsage("r1", 1234, "2026-01-02T00:00:00.000Z");
        await store.setSlimmedAt("r1", "2026-01-03T00:00:00.000Z");
        await store.setCancelReason("r1", "too slow");
        await store.updateRunStatus("r1", "cancelled");
        expect(await store.readRunMeta("r1")).toMatchObject({
          disk_bytes: 1234,
          disk_measured_at: "2026-01-02T00:00:00.000Z",
          slimmed_at: "2026-01-03T00:00:00.000Z",
          cancel_reason: "too slow",
          status: "cancelled",
        });
        expect((await store.listRuns())[0]).toMatchObject({
          disk_bytes: 1234,
          slimmed_at: "2026-01-03T00:00:00.000Z",
          cancel_reason: "too slow",
        });
      });

      it("deletes every run-scoped row and leaves other runs alone", async () => {
        const policy: FeedbackLoopConfig = { target: "a", max_replays: 1, on_max_replays: "wait_for_human", replay_session: "resume" };
        for (const runId of ["r1", "r2"]) {
          await create({ runId, submission: { key: `s-${runId}`, requestHash: "h" } });
          await store.createStageExecution(runId, "a");
          await store.appendStageEvent(runId, "a", { event: "started" });
          await store.writeEnvelope(runId, "a", envelope("x"));
          await store.upsertVerificationCheckResult(runId, "a", { check_id: "c", check_type: "command", status: "passed" });
          await store.createFeedbackLoop(runId, { loop_id: "L", source_stage_id: "a", source_attempt: 1, policy });
          await store.createFeedbackReplay(runId, {
            replay_id: "R",
            loop_id: "L",
            source_stage_id: "a",
            source_attempt: 1,
            target_stage_id: "a",
            replay_number: 1,
            max_replays: 1,
            replay_session: "resume",
            route_stage_ids: ["a"],
            feedback_envelope: envelope("again"),
          });
          await store.createFeedbackReplayStagePass(runId, { replay_id: "R", stage_id: "a", stage_attempt: 2, session_mode: "resume" });
          await store.createForkGeneration(runId, { generation_id: "G", replay_id: "R", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: [] });
        }
        await store.deleteRun("r1");
        expect(await store.readRunIdentity("r1")).toBeUndefined();
        await expect(store.readRun("r1")).rejects.toThrow("Run not found: r1");
        expect(await store.getRunBySubmission("s-r1")).toBeNull();
        expect(await store.listStageEvents("r1", "a")).toEqual([]);
        expect(await store.listStageExecutions("r1", "a")).toEqual([]);
        expect(await store.listVerificationCheckResults("r1", "a")).toEqual([]);
        expect((await store.listRuns()).map((r) => r.run_id)).toEqual(["r2"]);

        // The id can be used again, with nothing left over from the deleted run.
        await create({ runId: "r1" });
        expect(await store.countStageAttempts("r1", "a")).toBe(0);
        expect(await store.listFeedbackLoops("r1")).toEqual([]);
        expect(await store.listForkGenerations("r1")).toEqual([]);
        await expect(store.getFeedbackReplay("r1", "R")).rejects.toThrow("Feedback replay not found");
        await store.createFeedbackLoop("r1", { loop_id: "L", source_stage_id: "a", source_attempt: 1, policy });
        expect(await store.listFeedbackReplays("r1", "L")).toEqual([]);
        expect((await store.readRun("r1")).stages).toEqual([]);

        expect((await store.readRun("r2")).stages[0]?.envelope?.summary).toBe("x");
        expect(await store.listFeedbackLoops("r2")).toHaveLength(1);
        expect(await store.listFeedbackReplayStagePasses("r2", "R")).toHaveLength(1);
        expect(await store.listForkGenerations("r2", { replayId: "R" })).toHaveLength(1);
      });
    });

    describe("projects and triggers", () => {
      it("registers existing project directories once", async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "sf-runstore-conf-"));
        try {
          const key = await store.ensureProject(dir);
          expect(await store.ensureProject(dir)).toBe(key);
          expect(await store.listRegisteredProjects()).toEqual([key]);
          await expect(store.ensureProject(path.join(dir, "missing"))).rejects.toThrow("project_root does not exist");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it("upserts, fires and lists triggers", async () => {
        const created = await store.upsertTrigger({ id: "t2", definitionRef: "a.trigger.yaml", enabled: true });
        expect(created).toMatchObject({ id: "t2", definition_ref: "a.trigger.yaml", enabled: true });
        expect(created.last_fired_at).toBeUndefined();
        await store.upsertTrigger({ id: "t1", definitionRef: "b.trigger.yaml", enabled: false });
        const updated = await store.upsertTrigger({ id: "t2", definitionRef: "c.trigger.yaml", enabled: false });
        expect(updated).toMatchObject({ definition_ref: "c.trigger.yaml", enabled: false, created_at: created.created_at });
        expect((await store.listTriggers()).map((t) => t.id)).toEqual(["t1", "t2"]);
        expect(await store.getTrigger("nope")).toBeNull();

        await store.recordTriggerFired("t2", "run-a");
        await store.recordTriggerFired("t2", "run-b");
        await store.recordTriggerFired("t2", "run-c");
        expect((await store.getTrigger("t2"))?.last_run_id).toBe("run-c");
        expect((await store.listTriggerFires("t2", 2)).map((f) => f.run_id)).toEqual(["run-c", "run-b"]);
        expect(await store.listTriggerFires("t1", 10)).toEqual([]);
        await expect(store.recordTriggerFired("nope", "r")).rejects.toThrow("Trigger not found: nope");

        // A failed fire is listed with no run and an error code, and leaves last_run_id alone.
        await store.recordTriggerFireFailed("t2", { code: "trigger.revision_not_found", message: "no such revision" });
        const [failed, previous] = await store.listTriggerFires("t2", 2);
        expect(failed).toEqual({
          fired_at: failed!.fired_at,
          run_id: null,
          error_code: "trigger.revision_not_found",
          error: "no such revision",
        });
        expect(previous).toEqual({ fired_at: previous!.fired_at, run_id: "run-c" });
        expect((await store.getTrigger("t2"))?.last_run_id).toBe("run-c");

        await store.setTriggerNextRun("t1", "2030-01-01T00:00:00.000Z");
        expect((await store.getTrigger("t1"))?.next_run_at).toBe("2030-01-01T00:00:00.000Z");
        await expect(store.setTriggerNextRun("nope", "x")).rejects.toThrow("Trigger not found: nope");
      });

      it("keeps adapter state per trigger and key", async () => {
        expect(await store.getTriggerAdapterState("t1", "cursor")).toBeNull();
        expect(await store.getTriggerAdapterStateMeta("t1", "cursor")).toBeNull();
        await store.setTriggerAdapterState("t1", "cursor", "a");
        await store.setTriggerAdapterState("t1", "cursor", "b");
        await store.setTriggerAdapterState("t2", "cursor", "z");
        expect(await store.getTriggerAdapterState("t1", "cursor")).toBe("b");
        expect((await store.getTriggerAdapterStateMeta("t1", "cursor"))?.value).toBe("b");
        expect(await store.getTriggerAdapterState("t2", "cursor")).toBe("z");
      });
    });
  });
}

function envelope(summary: string): StageEnvelope {
  return { status: "success", summary, artifacts: [] };
}

/** Wait until the millisecond clock moves, so rows written after this sort after rows written before. */
async function tick(): Promise<void> {
  const start = Date.now();
  while (Date.now() === start) await new Promise((resolve) => setTimeout(resolve, 1));
}
