import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compilePipelineRevision } from "../catalog/revision.js";
import { catalogPath } from "../config/catalogSource.js";
import { createMemoryCatalogSource } from "../config/memoryCatalogSource.js";
import { MemoryArtifactStore } from "../artifacts/memoryStore.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import { artifactRow, versionRow } from "./artifactStoreConformance.js";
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
    const owner = LOCAL_OWNER;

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

        const meta = await store.readRunMeta(owner, "r1");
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
        expect(await store.readTaskYaml(owner, "r1")).toBe("id: t\n");
        expect(await store.readPipelineBody(owner, "r1")).toBeNull();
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
        const meta = await store.readRunMeta(owner, "full");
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
        expect((await store.readRunMeta(owner, a.runId)).run_id).toBe(a.runId);
      });

      it("keeps the owner and the engine", async () => {
        const other = ownerScope("tenant-b");
        await create({ runId: "mine" });
        await create({ runId: "theirs", owner: other, engine: "next" });
        expect((await store.readRunMeta(owner, "mine")).ownerScope).toBe(LOCAL_OWNER.id);
        expect((await store.readRunMeta(owner, "mine")).engine).toBe("current");
        expect((await store.readRunMeta(other, "theirs")).ownerScope).toBe("tenant-b");
        expect((await store.readRunMeta(other, "theirs")).engine).toBe("next");
      });

      it("pins the catalog revision hash", async () => {
        await create({ runId: "pinned", catalogRevision: "sha256:abc", pipelinePath: "/cat/p.pipeline.yaml" });
        await create({ runId: "inline", inlinePipeline: { id: "p", stages: [] } as never });
        expect((await store.readRunMeta(owner, "pinned")).catalog_revision).toBe("sha256:abc");
        expect((await store.readRun(owner, "pinned")).catalog_revision).toBe("sha256:abc");
        expect((await store.readRun(owner, "inline")).catalog_revision).toBeNull();
      });

      it("stores an inline pipeline body and marks the source inline", async () => {
        await create({ runId: "r1", inlinePipeline: { id: "p", stages: [] } as never });
        const meta = await store.readRunMeta(owner, "r1");
        expect(meta.pipeline_source).toBe("inline");
        expect(meta.inline_pipeline).toEqual({ id: "p", stages: [] });
        expect(JSON.parse((await store.readPipelineBody(owner, "r1"))!)).toEqual({ id: "p", stages: [] });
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
        expect(await store.findRunByDispatchKey?.(owner, "k1")).toMatchObject({ runId: "r1", created: false });
        expect(await store.findRunByDispatchKey?.(owner, "missing")).toBeUndefined();
        await expect(store.readRunMeta(owner, "r2")).rejects.toThrow("Run not found: r2");
      });

      it("creates one run when two calls race on a dispatch key", async () => {
        const results = await Promise.all([
          create({ runId: "a", dispatchKey: "k" }),
          create({ runId: "b", dispatchKey: "k" }),
        ]);
        expect(new Set(results.map((r) => r.runId)).size).toBe(1);
        expect(results.map((r) => r.created).sort()).toEqual([false, true]);
        expect((await store.listRuns(owner)).map((r) => r.run_id)).toEqual([results[0]!.runId]);
      });

      it("records a submission and rejects a second run for the same key", async () => {
        await create({ runId: "r1", submission: { key: "s1", requestHash: "h1" } });
        expect(await store.getRunBySubmission(owner, "s1")).toEqual({ key: "s1", requestHash: "h1", runId: "r1" });
        expect(await store.getRunBySubmission(owner, "nope")).toBeNull();
        const error = await create({ runId: "r2", submission: { key: "s1", requestHash: "h2" } }).catch((e) => e);
        expect(error).toBeInstanceOf(RunSubmissionExistsError);
        expect((error as RunSubmissionExistsError).submission).toEqual({ key: "s1", requestHash: "h1", runId: "r1" });
      });

      it("throws Run not found for reads and writes on a missing run", async () => {
        await expect(store.readRunMeta(owner, "nope")).rejects.toThrow("Run not found: nope");
        await expect(store.readRun(owner, "nope")).rejects.toThrow("Run not found: nope");
        await expect(store.readTaskYaml(owner, "nope")).rejects.toThrow("Run not found");
        await expect(store.updateRunStatus(owner, "nope", "failed")).rejects.toThrow("Run not found");
        await expect(store.tryUpdateRunStatus(owner, "nope", "failed", "running")).rejects.toThrow("Run not found");
        await expect(store.setCancelReason(owner, "nope", "x")).rejects.toThrow("Run not found");
        await expect(store.setRunDiskUsage(owner, "nope", 1, "2026-01-01T00:00:00.000Z")).rejects.toThrow("Run not found");
        await expect(store.setSlimmedAt(owner, "nope", "2026-01-01T00:00:00.000Z")).rejects.toThrow("Run not found");
        await expect(store.updateRunManifest(owner, "nope", {})).rejects.toThrow("Run not found");
        await expect(store.updatePipelineDag(owner, "nope", linearCompatDagSnapshot(["a"]))).rejects.toThrow("Run not found");
        await expect(store.patchRunWorkspaceBinding(owner, "nope", { ref: "x" })).rejects.toThrow("Run not found");
        await expect(store.createStageExecution(owner, "nope", "a")).rejects.toThrow("Run not found");
        await expect(store.deleteRun(owner, "nope")).rejects.toThrow("Run not found: nope");
        expect(await store.readRunIdentity(owner, "nope")).toBeUndefined();
        expect(await store.readRunOrigin(owner, "nope")).toBeNull();
      });
    });

    describe("status", () => {
      it("stamps finished_at on the first terminal status and keeps it", async () => {
        await create({ runId: "r1" });
        await store.updateRunStatus(owner, "r1", "succeeded");
        const first = (await store.readRunMeta(owner, "r1")).finished_at;
        expect(first).toBeDefined();
        await tick();
        await store.updateRunStatus(owner, "r1", "failed");
        const meta = await store.readRunMeta(owner, "r1");
        expect(meta.status).toBe("failed");
        expect(meta.finished_at).toBe(first);
      });

      it("clears finished_at when the run leaves a terminal status", async () => {
        await create({ runId: "r1" });
        await store.updateRunStatus(owner, "r1", "cancelled");
        await store.updateRunStatus(owner, "r1", "queued");
        const meta = await store.readRunMeta(owner, "r1");
        expect(meta.status).toBe("queued");
        expect(meta.finished_at).toBeUndefined();
      });

      it("moves updated_at forward on a status change", async () => {
        await create({ runId: "r1" });
        const before = (await store.readRunMeta(owner, "r1")).updated_at!;
        await tick();
        await store.updateRunStatus(owner, "r1", "queued");
        expect((await store.readRunMeta(owner, "r1")).updated_at! > before).toBe(true);
      });

      it("changes status only from the expected status", async () => {
        await create({ runId: "r1", status: "queued" });
        expect(await store.tryUpdateRunStatus(owner, "r1", "running", "created")).toBe(false);
        expect((await store.readRunMeta(owner, "r1")).status).toBe("queued");
        expect(await store.tryUpdateRunStatus(owner, "r1", "running", "queued")).toBe(true);
        expect((await store.readRunMeta(owner, "r1")).status).toBe("running");
        expect(await store.tryUpdateRunStatus(owner, "r1", "succeeded", "running")).toBe(true);
        expect((await store.readRunMeta(owner, "r1")).finished_at).toBeDefined();
      });

      it("reads identity and the raw origin", async () => {
        await create({ runId: "r1", origin: "ui", projectRoot: "/work/proj" });
        await store.updateRunStatus(owner, "r1", "failed");
        const identity = await store.readRunIdentity(owner, "r1");
        expect(identity).toMatchObject({
          pipelineId: "p",
          projectRoot: path.resolve("/work/proj"),
          status: "failed",
          origin: "ui",
        });
        expect(identity?.finishedAt).toBe((await store.readRunMeta(owner, "r1")).finished_at);
        expect(await store.readRunOrigin(owner, "r1")).toBe("ui");
        expect((await store.readRunMeta(owner, "r1")).origin).toBeUndefined();
      });

      it("surfaces only the eval origin on run meta", async () => {
        await create({ runId: "e1", origin: "eval" });
        expect((await store.readRunMeta(owner, "e1")).origin).toBe("eval");
        expect((await store.readRunIdentity(owner, "e1"))?.origin).toBe("eval");
      });
    });

    describe("run fields", () => {
      it("patches the workspace binding", async () => {
        await create({ runId: "r1" });
        await store.patchRunWorkspaceBinding(owner, "r1", { checkoutRoot: "/co", resolvedSha: "sha" });
        expect((await store.readRun(owner, "r1")).binding).toEqual({ kind: "checkout", resolved_sha: "sha", checkout_root: "/co" });
        await store.patchRunWorkspaceBinding(owner, "r1", { repository: "acme/app", ref: "main", runBranch: "sf/r1" });
        expect((await store.readRun(owner, "r1")).binding).toEqual({
          kind: "repository",
          repository: "acme/app",
          ref: "main",
          resolved_sha: "sha",
          run_branch: "sf/r1",
          checkout_root: "/co",
        });
      });

      it("treats an empty binding patch as a no-op", async () => {
        await expect(store.patchRunWorkspaceBinding(owner, "nope", {})).resolves.toBeUndefined();
      });

      it("appends config origins without duplicates", async () => {
        await create({ runId: "r1" });
        await store.appendConfigOrigins(owner, "r1", [
          { name: "mcp", origin: "catalog", path: "/a" },
          { name: "mcp", origin: "catalog", path: "/a" },
        ]);
        await store.appendConfigOrigins(owner, "r1", [
          { name: "mcp", origin: "catalog", path: "/a" },
          { name: "skill", origin: "workspace" },
        ]);
        await store.appendConfigOrigins(owner, "r1", []);
        expect((await store.readRunMeta(owner, "r1")).config_origins).toEqual([
          { name: "mcp", origin: "catalog", path: "/a" },
          { name: "skill", origin: "workspace" },
        ]);
      });

      it("replaces and clears the run manifest", async () => {
        await create({ runId: "r1" });
        await store.updateRunManifest(owner, "r1", { v: 2 });
        expect((await store.readRunMeta(owner, "r1")).run_manifest).toEqual({ v: 2 });
        await store.updateRunManifest(owner, "r1", null);
        expect((await store.readRunMeta(owner, "r1")).run_manifest).toBeUndefined();
      });

      it("replaces the pipeline DAG snapshot", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a"]) });
        await store.updatePipelineDag(owner, "r1", linearCompatDagSnapshot(["a", "b"]));
        expect((await store.readRunMeta(owner, "r1")).pipeline_dag?.stage_ids).toEqual(["a", "b"]);
        expect((await store.readRun(owner, "r1")).stages.map((s) => s.stage_id)).toEqual(["a", "b"]);
      });

      it("returns copies, not live rows", async () => {
        await create({ runId: "r1", runManifest: { v: 1 } });
        const meta = await store.readRunMeta(owner, "r1");
        (meta.run_manifest as { v: number }).v = 99;
        expect((await store.readRunMeta(owner, "r1")).run_manifest).toEqual({ v: 1 });
      });
    });

    describe("stages and attempts", () => {
      beforeEach(async () => {
        await create({ runId: "r1" });
      });

      it("numbers attempts from 1 per stage", async () => {
        const first = await store.createStageExecution(owner, "r1", "a");
        expect(first).toEqual({
          run_id: "r1",
          stage_id: "a",
          attempt: 1,
          status: "pending",
          verification_outcome: "not_run",
          envelope: null,
          auto_resume_count: 0,
        });
        expect((await store.createStageExecution(owner, "r1", "a")).attempt).toBe(2);
        expect((await store.createStageExecution(owner, "r1", "b")).attempt).toBe(1);
        expect(await store.countStageAttempts(owner, "r1", "a")).toBe(2);
        expect(await store.countStageAttempts(owner, "r1", "zzz")).toBe(0);
        expect((await store.listStageExecutions(owner, "r1", "a")).map((e) => e.attempt)).toEqual([1, 2]);
        expect((await store.getLatestStageExecution(owner, "r1", "a"))?.attempt).toBe(2);
        expect(await store.getLatestStageExecution(owner, "r1", "zzz")).toBeNull();
        expect(await store.listStageExecutions(owner, "r1", "zzz")).toEqual([]);
      });

      it("patches an attempt: status, outcome, times, usage, cost and route", async () => {
        await store.createStageExecution(owner, "r1", "a");
        const usage = {
          costUsd: 0.5,
          models: {
            "m/x": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0.5 },
          },
        };
        await store.updateStageExecution(owner, "r1", "a", 1, {
          status: "succeeded",
          verification_outcome: "passed",
          started_at: "2026-01-01T00:00:00.000Z",
          finished_at: "2026-01-01T00:01:00.000Z",
          cost_usd: 0.5,
          usage,
          auto_resume_count: 2,
          function_route: { status: "selected", nextStageIds: ["b"] },
        });
        expect(await store.getStageExecution(owner, "r1", "a", 1)).toEqual({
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
        await store.updateStageExecution(owner, "r1", "a", 1, { function_route: null });
        expect((await store.getStageExecution(owner, "r1", "a", 1)).function_route).toBeUndefined();
      });

      it("throws when the attempt does not exist", async () => {
        await expect(store.getStageExecution(owner, "r1", "a", 1)).rejects.toThrow("Stage execution not found: r1/a attempt 1");
        await expect(store.updateStageExecution(owner, "r1", "a", 1, { status: "running" })).rejects.toThrow(
          "Stage execution not found",
        );
      });

      it("lists the latest attempt of each stage that is interrupted", async () => {
        await create({ runId: "r0" });
        await store.createStageExecution(owner, "r1", "a");
        await store.updateStageExecution(owner, "r1", "a", 1, { status: "interrupted" });
        await store.createStageExecution(owner, "r1", "a");
        await store.updateStageExecution(owner, "r1", "a", 2, { status: "running" });
        await store.createStageExecution(owner, "r1", "c");
        await store.updateStageExecution(owner, "r1", "c", 1, { status: "interrupted" });
        await store.createStageExecution(owner, "r1", "b");
        await store.updateStageExecution(owner, "r1", "b", 1, { status: "interrupted" });
        await store.createStageExecution(owner, "r0", "z");
        await store.updateStageExecution(owner, "r0", "z", 1, { status: "interrupted" });
        const rows = await store.listInterruptedStageExecutions(owner);
        expect(rows.map((e) => `${e.run_id}/${e.stage_id}/${e.attempt}`)).toEqual(["r0/z/1", "r1/b/1", "r1/c/1"]);
      });

      it("orders stage ids by byte value, not locale", async () => {
        for (const stageId of ["unit_tests", "unit-lint", "Build"]) {
          await store.createStageExecution(owner, "r1", stageId);
          await store.updateStageExecution(owner, "r1", stageId, 1, { status: "interrupted" });
        }
        expect((await store.listInterruptedStageExecutions(owner)).map((e) => e.stage_id)).toEqual([
          "Build",
          "unit-lint",
          "unit_tests",
        ]);
      });

      it("writes envelopes per attempt and reads the latest", async () => {
        await store.createStageExecution(owner, "r1", "a");
        await store.createStageExecution(owner, "r1", "a");
        await store.writeEnvelope(owner, "r1", "a", envelope("one"), { attempt: 1 });
        // The latest attempt has none yet: fall back to the stage's last written envelope.
        expect((await store.readEnvelope(owner, "r1", "a")).summary).toBe("one");
        await expect(store.readEnvelope(owner, "r1", "a", 2)).rejects.toThrow("Envelope not found: r1/a");
        await store.writeEnvelope(owner, "r1", "a", envelope("two"), { attempt: 2 });
        expect((await store.readEnvelope(owner, "r1", "a")).summary).toBe("two");
        expect((await store.readEnvelope(owner, "r1", "a", 1)).summary).toBe("one");
        expect((await store.getStageExecution(owner, "r1", "a", 2)).envelope?.summary).toBe("two");
        await expect(store.readEnvelope(owner, "r1", "b")).rejects.toThrow("Envelope not found: r1/b");
      });

      it("appends stage events per attempt with a store timestamp", async () => {
        await store.appendStageEvent(owner, "r1", "a", { event: "started" });
        await store.appendStageEvent(owner, "r1", "a", { event: "failed", reason: "boom", at: "1999" } as never);
        await store.appendStageEvent(owner, "r1", "a", { event: "started" }, { attempt: 2 });
        const all = await store.listStageEvents(owner, "r1", "a");
        expect(all.map((e) => e.event)).toEqual(["started", "failed", "started"]);
        expect(all[1]).toMatchObject({ event: "failed", reason: "boom" });
        for (const e of all) expect(e.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect((await store.listStageEvents(owner, "r1", "a", 2)).map((e) => e.event)).toEqual(["started"]);
        expect(await store.listStageEvents(owner, "r1", "zzz")).toEqual([]);
        await expect(store.appendStageEvent(owner, "nope", "a", { event: "started" })).rejects.toThrow("Run not found");
      });

      it("records verification checks per attempt in write order", async () => {
        await store.createStageExecution(owner, "r1", "a");
        await store.createStageExecution(owner, "r1", "a");
        await store.upsertVerificationCheckResult(owner, "r1", "a", { check_id: "c2", check_type: "command", status: "running", started_at: "t0", evidence: { n: 1 } });
        await store.upsertVerificationCheckResult(owner, "r1", "a", { check_id: "c1", check_type: "command", status: "pending" }, { attempt: 2 });
        await store.upsertVerificationCheckResult(owner, "r1", "a", { check_id: "c1", check_type: "command", status: "passed" });
        await store.upsertVerificationCheckResult(owner, "r1", "a", { check_id: "c2", check_type: "command", status: "failed", finished_at: "t1" });
        const attempt1 = await store.listVerificationCheckResults(owner, "r1", "a", 1);
        expect(attempt1).toEqual([
          { run_id: "r1", stage_id: "a", attempt: 1, check_id: "c2", check_type: "command", status: "failed", started_at: "t0", finished_at: "t1", evidence: { n: 1 } },
          { run_id: "r1", stage_id: "a", attempt: 1, check_id: "c1", check_type: "command", status: "passed" },
        ]);
        const all = await store.listVerificationCheckResults(owner, "r1", "a");
        expect(all.map((c) => `${c.attempt}:${c.check_id}`)).toEqual(["1:c2", "1:c1", "2:c1"]);
        await expect(
          store.upsertVerificationCheckResult(owner, "r1", "a", { check_id: "x", check_type: "command", status: "pending" }, { attempt: 9 }),
        ).rejects.toThrow("Stage execution not found");
      });
    });

    describe("run detail and gates", () => {
      it("projects stages from the DAG with status from the latest attempt's events", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b"]) });
        await store.createStageExecution(owner, "r1", "a");
        await store.appendStageEvent(owner, "r1", "a", { event: "started" });
        await store.appendStageEvent(owner, "r1", "a", { event: "failed", reason: "x" });
        await store.updateStageExecution(owner, "r1", "a", 1, { cost_usd: 1 });
        await store.createStageExecution(owner, "r1", "a");
        await store.appendStageEvent(owner, "r1", "a", { event: "started" }, { attempt: 2 });
        await store.appendStageEvent(owner, "r1", "a", { event: "succeeded" }, { attempt: 2 });
        await store.updateStageExecution(owner, "r1", "a", 2, { cost_usd: 2 });
        await store.writeEnvelope(owner, "r1", "a", envelope("done"), { attempt: 2 });

        const detail = await store.readRun(owner, "r1");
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
        await store.appendStageEvent(owner, "r1", "b", { event: "started" });
        await store.ensureStageWorkspace(owner, "r1", "a");
        await store.createStageExecution(owner, "r1", "c");
        expect((await store.readRun(owner, "r1")).stages.map((s) => s.stage_id)).toEqual(["a", "b"]);
      });

      it("opens a gate on an operator prompt and closes it on the answer", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a"]) });
        await store.createStageExecution(owner, "r1", "a");
        await store.appendStageEvent(owner, "r1", "a", { event: "started" });
        await store.appendStageEvent(owner, "r1", "a", {
          event: "operator_prompt",
          prompt: { kind: "free_text", message: "Which env?", id: "q1" },
        });
        await store.appendStageEvent(owner, "r1", "a", { event: "waiting_for_input" });

        const waiting = await store.readRun(owner, "r1");
        expect(waiting.stages[0]?.status).toBe("waiting_for_input");
        expect(waiting.stages[0]?.pending_prompt).toMatchObject({ kind: "free_text", id: "q1" });
        const [summary] = await store.listRuns(owner);
        expect(summary).toMatchObject({ run_id: "r1", waiting_stage_id: "a", waiting_prompt_id: "q1" });

        await store.appendStageEvent(owner, "r1", "a", {
          event: "operator_answer",
          promptId: "q1",
          answer: { promptId: "q1", kind: "free_text", text: "prod" },
        });
        await store.appendStageEvent(owner, "r1", "a", { event: "resumed" });
        const answered = await store.readRun(owner, "r1");
        expect(answered.stages[0]?.status).toBe("running");
        expect(answered.stages[0]?.pending_prompt).toBeUndefined();
        const [after] = await store.listRuns(owner);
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
        const meta = await store.readRunMeta(owner, runId);
        const dagIds = meta.pipeline_dag?.stage_ids;
        const ids = dagIds?.length ? dagIds : actual.stages.map((s) => s.stage_id);
        const artifactsOf = new Map(actual.stages.map((s) => [s.stage_id, s.artifacts]));
        const snapshots: StageSnapshot[] = [];
        for (const stageId of ids) {
          const executions = await store.listStageExecutions(owner, runId, stageId);
          const latest = latestStageExecution(executions);
          const events = await store.listStageEvents(owner, runId, stageId, latest?.attempt);
          const envelope = latest?.envelope ?? (await store.readEnvelope(owner, runId, stageId).catch(() => null));
          snapshots.push(
            projectStageSnapshot({ stageId, executions, events, envelope, artifacts: artifactsOf.get(stageId) ?? [] }),
          );
        }
        const stages = dagIds?.length ? orderStageSnapshots(dagIds, snapshots) : snapshots;
        const loops = await store.listFeedbackLoops(owner, runId);
        const replays = (await Promise.all(loops.map((l) => store.listFeedbackReplays(owner, runId, l.loop_id)))).flat();
        const stagePasses = (
          await Promise.all(replays.map((r) => store.listFeedbackReplayStagePasses(owner, runId, r.replay_id)))
        ).flat();
        const feedback = projectFeedbackHistory({
          loops,
          replays,
          stagePasses,
          forkGenerations: await store.listForkGenerations(owner, runId),
        });
        return {
          detail: projectRunDetail(meta, stages, await store.readTaskYaml(owner, runId), meta.pipeline_dag ?? null, feedback),
          summary: projectRunSummary(meta, stages, { active_feedback_loop: feedback.active_feedback_loop }),
        };
      }

      it("reads and lists runs as the kernel projection of their rows", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b", "c"]), checkoutRoot: "/co" });
        await store.createStageExecution(owner, "r1", "a");
        await store.appendStageEvent(owner, "r1", "a", { event: "started" });
        await store.appendStageEvent(owner, "r1", "a", { event: "failed", reason: "x" });
        await store.updateStageExecution(owner, "r1", "a", 1, { cost_usd: 1 });
        await store.createStageExecution(owner, "r1", "a");
        await store.appendStageEvent(owner, "r1", "a", { event: "started" }, { attempt: 2 });
        await store.appendStageEvent(owner, "r1", "a", { event: "succeeded" }, { attempt: 2 });
        await store.updateStageExecution(owner, "r1", "a", 2, { cost_usd: 2 });
        await store.writeEnvelope(owner, "r1", "a", envelope("done"), { attempt: 2 });
        await store.createStageExecution(owner, "r1", "b");
        await store.appendStageEvent(owner, "r1", "b", { event: "started" });
        await store.appendStageEvent(owner, "r1", "b", {
          event: "operator_prompt",
          prompt: { kind: "free_text", message: "Which env?", id: "q1" },
        });
        await store.appendStageEvent(owner, "r1", "b", { event: "waiting_for_input" });
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await store.createFeedbackReplay(owner, "r1", {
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
        await store.createFeedbackReplayStagePass(owner, "r1", { replay_id: "R1", stage_id: "b", stage_attempt: 2, session_mode: "resume" });
        await store.createFeedbackReplayStagePass(owner, "r1", { replay_id: "R1", stage_id: "a", stage_attempt: 2, session_mode: "resume" });
        await store.createForkGeneration(owner, "r1", { generation_id: "G1", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: ["a#1"] });
        await tick();
        await store.createForkGeneration(owner, "r1", { generation_id: "G2", replay_id: "R1", fork_parent_stage_id: "a", generation_number: 2, clone_stage_ids: ["a#2"] });
        await store.updateFeedbackLoop(owner, "r1", "L1", { state: "waiting_for_human" });
        await tick();
        await create({ runId: "r2" });
        await store.appendStageEvent(owner, "r2", "y", { event: "started" });
        await store.appendStageEvent(owner, "r2", "x", { event: "started" });
        await store.appendStageEvent(owner, "r2", "x", { event: "succeeded" });
        await store.updateRunStatus(owner, "r2", "succeeded");

        const listed = await store.listRuns(owner);
        for (const runId of ["r1", "r2"]) {
          const actual = await store.readRun(owner, runId);
          const projected = await projectFromRows(runId, actual);
          expect(actual).toEqual(projected.detail);
          expect(listed.find((s) => s.run_id === runId)).toEqual(projected.summary);
        }
        const r1 = await store.readRun(owner, "r1");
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
        await store.updateRunStatus(owner, "r2", "failed");

        expect((await store.listRuns(owner)).map((r) => r.run_id)).toEqual(["r2", "r1"]);
        expect((await store.listRuns(owner, { origin: "any" })).map((r) => r.run_id)).toEqual(["r3", "r2", "r1"]);
        expect((await store.listRuns(owner, { origin: "eval" })).map((r) => r.run_id)).toEqual(["r3"]);
        expect((await store.listRuns(owner, { status: "failed" })).map((r) => r.run_id)).toEqual(["r2"]);
        expect((await store.listRuns(owner, { pipeline: "p1" })).map((r) => r.run_id)).toEqual(["r1"]);
        expect((await store.listRuns(owner, { pipeline: " /cat/p2.pipeline.yaml " })).map((r) => r.run_id)).toEqual(["r2"]);
        expect((await store.listRuns(owner, { caller_id: "c1" })).map((r) => r.run_id)).toEqual(["r1"]);
        const since = (await store.readRunMeta(owner, "r2")).created_at;
        expect((await store.listRuns(owner, { since, origin: "any" })).map((r) => r.run_id)).toEqual(["r3", "r2"]);
      });

      it("lists only the given owner's runs", async () => {
        const other = ownerScope("tenant-b");
        await create({ runId: "mine" });
        await tick();
        await create({ runId: "theirs", owner: other });
        expect((await store.listRuns(owner)).map((r) => r.run_id)).toEqual(["mine"]);
        expect((await store.listRuns(other)).map((r) => r.run_id)).toEqual(["theirs"]);
        expect(await store.listRuns(ownerScope("nobody"))).toEqual([]);
        const all = await store.listRunsAllOwners();
        expect(all.map(({ owner: rowOwner, row }) => [rowOwner.id, row.run_id])).toEqual([
          ["tenant-b", "theirs"],
          [LOCAL_OWNER.id, "mine"],
        ]);
      });

      it("summarises a run with compact stages and binding", async () => {
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b"]), checkoutRoot: "/co" });
        await store.createStageExecution(owner, "r1", "a");
        await store.updateStageExecution(owner, "r1", "a", 1, { cost_usd: 0.25 });
        await store.appendStageEvent(owner, "r1", "a", { event: "started" });
        await store.setCancelReason(owner, "r1", "operator");
        const [summary] = await store.listRuns(owner);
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

      it("carries a run's token total in its summary and detail, summed over attempts and stages", async () => {
        const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
          costUsd: 0.1,
          models: {
            "m/one": {
              inputTokens: input,
              outputTokens: output,
              cacheReadInputTokens: cacheRead,
              cacheCreationInputTokens: cacheWrite,
              costUsd: 0.1,
            },
          },
        });
        await create({ runId: "r1", pipelineDag: linearCompatDagSnapshot(["a", "b", "c"]) });
        await store.createStageExecution(owner, "r1", "a");
        await store.updateStageExecution(owner, "r1", "a", 1, { cost_usd: 0.1, usage: usage(100, 20, 5, 1) });
        await store.createStageExecution(owner, "r1", "a");
        await store.updateStageExecution(owner, "r1", "a", 2, { cost_usd: 0.1, usage: usage(10, 2, 0, 0) });
        await store.createStageExecution(owner, "r1", "b");
        await store.updateStageExecution(owner, "r1", "b", 1, { cost_usd: 0.1, usage: usage(1000, 300, 0, 0) });
        await store.createStageExecution(owner, "r1", "c");
        await create({ runId: "r2" });
        const rows = await store.listRuns(owner);
        expect(rows.find((r) => r.run_id === "r1")?.total_tokens).toBe(1438);
        expect(rows.find((r) => r.run_id === "r2")?.total_tokens).toBeUndefined();
        expect((await store.readRun(owner, "r1")).total_tokens).toBe(1438);
      });

      it("returns stat rows oldest first inside an inclusive window, without eval runs", async () => {
        await create({ runId: "r1", pipelineId: "p1" });
        await tick();
        await create({ runId: "r2", pipelineId: "p2" });
        await tick();
        await create({ runId: "r3", pipelineId: "p1", origin: "eval" });
        await store.updateRunStatus(owner, "r2", "succeeded");
        const first = (await store.readRunMeta(owner, "r1")).created_at;
        const second = (await store.readRunMeta(owner, "r2")).created_at;
        expect(await store.listRunStatRows(owner, { since: first, until: second })).toEqual([
          { pipeline_id: "p1", status: "running", created_at: first },
          { pipeline_id: "p2", status: "succeeded", created_at: second },
        ]);
        expect(await store.listRunStatRows(owner, { since: first, until: first })).toHaveLength(1);
        expect((await store.listRunStatRows(owner, { since: first, until: "9999", status: "succeeded" })).map((r) => r.pipeline_id)).toEqual(["p2"]);
        expect((await store.listRunStatRows(owner, { since: first, until: "9999", pipeline: "p1" })).map((r) => r.created_at)).toEqual([first]);
      });

      it("returns overview rows newest first with summed attempt cost", async () => {
        await create({ runId: "r1" });
        await tick();
        await create({ runId: "r2" });
        await tick();
        await create({ runId: "r3", origin: "eval" });
        await store.createStageExecution(owner, "r1", "a");
        await store.createStageExecution(owner, "r1", "a");
        await store.createStageExecution(owner, "r1", "b");
        await store.updateStageExecution(owner, "r1", "a", 1, { cost_usd: 1 });
        await store.updateStageExecution(owner, "r1", "a", 2, { cost_usd: 2 });
        await store.updateStageExecution(owner, "r1", "b", 1, { cost_usd: 0.5 });
        await store.updateRunStatus(owner, "r1", "succeeded");
        const rows = await store.listRunOverviewRows(owner, "2000-01-01T00:00:00.000Z");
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
        const loop = await store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        expect(loop).toMatchObject({ run_id: "r1", loop_id: "L1", state: "active", policy });
        expect(loop.current_replay_id).toBeUndefined();
        await tick();
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L0", source_stage_id: "b", source_attempt: 1, policy, state: "completed" });
        expect((await store.listFeedbackLoops(owner, "r1")).map((l) => l.loop_id)).toEqual(["L1", "L0"]);
        await expect(
          store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy }),
        ).rejects.toThrow();

        const deferred = { target: "a", feedback_envelope: envelope("again"), source_attempt: 2 };
        expect(await store.updateFeedbackLoop(owner, "r1", "L1", { current_replay_id: "R1", current_replay_number: 1, deferred_send_back: deferred })).toBe(true);
        expect(await store.getFeedbackLoop(owner, "r1", "L1")).toMatchObject({ current_replay_id: "R1", current_replay_number: 1, deferred_send_back: deferred });
        await store.updateFeedbackLoop(owner, "r1", "L1", { deferred_send_back: null });
        expect((await store.getFeedbackLoop(owner, "r1", "L1")).deferred_send_back).toBeUndefined();
      });

      it("updates a loop's state only from the expected state", async () => {
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        expect(await store.updateFeedbackLoop(owner, "r1", "L1", { state: "completed" }, { expectedState: "waiting_for_human" })).toBe(false);
        expect((await store.getFeedbackLoop(owner, "r1", "L1")).state).toBe("active");
        expect(await store.updateFeedbackLoop(owner, "r1", "L1", { state: "waiting_for_human" }, { expectedState: "active" })).toBe(true);
        expect((await store.getFeedbackLoop(owner, "r1", "L1")).state).toBe("waiting_for_human");
        await expect(store.updateFeedbackLoop(owner, "r1", "nope", { state: "completed" }, { expectedState: "active" })).rejects.toThrow("Feedback loop not found: r1/nope");
        await expect(store.updateFeedbackLoop(owner, "r1", "nope", { state: "completed" })).rejects.toThrow("Feedback loop not found");
        await expect(store.getFeedbackLoop(owner, "r1", "nope")).rejects.toThrow("Feedback loop not found");
        await expect(store.createFeedbackLoop(owner, "nope", { loop_id: "L", source_stage_id: "b", source_attempt: 1, policy })).rejects.toThrow("Run not found");
      });

      it("records replays and their stage passes", async () => {
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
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
        await store.createFeedbackReplay(owner, "r1", { ...replayInput, replay_id: "R2", replay_number: 2 });
        const r1 = await store.createFeedbackReplay(owner, "r1", { ...replayInput, replay_id: "R1", replay_number: 1 });
        expect(r1).toMatchObject({ run_id: "r1", replay_id: "R1", status: "scheduled", route_stage_ids: ["a", "b"] });
        expect((await store.listFeedbackReplays(owner, "r1", "L1")).map((r) => r.replay_id)).toEqual(["R1", "R2"]);
        await store.updateFeedbackReplay(owner, "r1", "R1", { status: "active" });
        expect((await store.getFeedbackReplay(owner, "r1", "R1")).status).toBe("active");
        await expect(store.createFeedbackReplay(owner, "r1", { ...replayInput, loop_id: "nope", replay_id: "X", replay_number: 3 })).rejects.toThrow("Feedback loop not found");
        await expect(store.updateFeedbackReplay(owner, "r1", "nope", { status: "failed" })).rejects.toThrow("Feedback replay not found: r1/nope");
        await expect(store.listFeedbackReplays(owner, "r1", "nope")).rejects.toThrow("Feedback loop not found");

        await store.createFeedbackReplayStagePass(owner, "r1", { replay_id: "R1", stage_id: "b", stage_attempt: 2, session_mode: "resume" });
        const pass = await store.createFeedbackReplayStagePass(owner, "r1", {
          replay_id: "R1",
          stage_id: "a",
          stage_attempt: 2,
          session_origin_attempt: 1,
          session_mode: "resume",
        });
        expect(pass).toEqual({ run_id: "r1", replay_id: "R1", stage_id: "a", stage_attempt: 2, session_origin_attempt: 1, session_mode: "resume", status: "pending" });
        expect((await store.listFeedbackReplayStagePasses(owner, "r1", "R1")).map((p) => p.stage_id)).toEqual(["a", "b"]);
        await store.createFeedbackReplayStagePass(owner, "r1", { replay_id: "R1", stage_id: "B_2", stage_attempt: 2, session_mode: "resume" });
        await store.createFeedbackReplayStagePass(owner, "r1", { replay_id: "R1", stage_id: "B-1", stage_attempt: 2, session_mode: "resume" });
        expect((await store.listFeedbackReplayStagePasses(owner, "r1", "R1")).map((p) => p.stage_id)).toEqual(["B-1", "B_2", "a", "b"]);
        await store.updateFeedbackReplayStagePass(owner, "r1", "R1", "a", { status: "succeeded", started_at: "t0", finished_at: "t1", emitted_envelope: envelope("ok") });
        expect((await store.listFeedbackReplayStagePasses(owner, "r1", "R1")).find((p) => p.stage_id === "a")).toMatchObject({ status: "succeeded", started_at: "t0", finished_at: "t1", emitted_envelope: { summary: "ok" } });
        await store.updateFeedbackReplayStagePass(owner, "r1", "R1", "a", { finished_at: null, emitted_envelope: null });
        const cleared = (await store.listFeedbackReplayStagePasses(owner, "r1", "R1")).find((p) => p.stage_id === "a")!;
        expect(cleared.finished_at).toBeUndefined();
        expect(cleared.emitted_envelope).toBeUndefined();
        await expect(store.updateFeedbackReplayStagePass(owner, "r1", "R1", "zzz", { status: "failed" })).rejects.toThrow("Feedback replay stage pass not found");
        await expect(store.createFeedbackReplayStagePass(owner, "r1", { replay_id: "nope", stage_id: "a", stage_attempt: 1, session_mode: "resume" })).rejects.toThrow("Feedback replay not found");
      });

      it("records fork generations, filtered and oldest first", async () => {
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await store.createFeedbackReplay(owner, "r1", {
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
        const g1 = await store.createForkGeneration(owner, "r1", { generation_id: "G1", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: ["a#1", "a#2"] });
        expect(g1).toMatchObject({ run_id: "r1", generation_id: "G1", status: "active", clone_stage_ids: ["a#1", "a#2"] });
        expect(g1.replay_id).toBeUndefined();
        await tick();
        await store.createForkGeneration(owner, "r1", { generation_id: "G2", replay_id: "R1", fork_parent_stage_id: "a", generation_number: 2, clone_stage_ids: ["a#3"] });
        await tick();
        await store.createForkGeneration(owner, "r1", { generation_id: "G3", fork_parent_stage_id: "b", generation_number: 1, clone_stage_ids: [] });
        expect((await store.listForkGenerations(owner, "r1")).map((g) => g.generation_id)).toEqual(["G1", "G2", "G3"]);
        expect((await store.listForkGenerations(owner, "r1", { replayId: "R1" })).map((g) => g.generation_id)).toEqual(["G2"]);
        expect((await store.listForkGenerations(owner, "r1", { forkParentStageId: "a" })).map((g) => g.generation_id)).toEqual(["G1", "G2"]);
        await store.updateForkGeneration(owner, "r1", "G1", { status: "superseded" });
        expect((await store.listForkGenerations(owner, "r1"))[0]?.status).toBe("superseded");
        await expect(store.updateForkGeneration(owner, "r1", "nope", { status: "completed" })).rejects.toThrow("Fork generation not found: r1/nope");
        await expect(store.createForkGeneration(owner, "r1", { generation_id: "G9", replay_id: "nope", fork_parent_stage_id: "a", generation_number: 9, clone_stage_ids: [] })).rejects.toThrow("Feedback replay not found");

        const detail = await store.readRun(owner, "r1");
        expect(detail.feedback_loops).toHaveLength(1);
        const history = detail.feedback_loops[0]!;
        expect(history.loop.loop_id).toBe("L1");
        expect(history.fork_generations.map((g) => g.generation_id)).toEqual(["G1", "G3"]);
        expect(history.replays.map((r) => r.replay.replay_id)).toEqual(["R1"]);
        expect(history.replays[0]?.fork_generations.map((g) => g.generation_id)).toEqual(["G2"]);
      });

      it("shows the most recently updated open loop as active", async () => {
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await tick();
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L2", source_stage_id: "b", source_attempt: 1, policy });
        await tick();
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L3", source_stage_id: "b", source_attempt: 1, policy, state: "completed" });
        await tick();
        await store.updateFeedbackLoop(owner, "r1", "L1", { state: "waiting_for_human" });
        expect((await store.readRun(owner, "r1")).active_feedback_loop?.loop_id).toBe("L1");
        expect((await store.listRuns(owner))[0]?.active_feedback_loop?.loop_id).toBe("L1");
        await store.updateFeedbackLoop(owner, "r1", "L1", { state: "abandoned" });
        await store.updateFeedbackLoop(owner, "r1", "L2", { state: "abandoned" });
        expect((await store.readRun(owner, "r1")).active_feedback_loop).toBeUndefined();
      });
    });

    describe("delete and retention", () => {
      it("records disk usage, slim time and cancel reason", async () => {
        await create({ runId: "r1" });
        await store.setRunDiskUsage(owner, "r1", 1234, "2026-01-02T00:00:00.000Z");
        await store.setSlimmedAt(owner, "r1", "2026-01-03T00:00:00.000Z");
        await store.setCancelReason(owner, "r1", "too slow");
        await store.updateRunStatus(owner, "r1", "cancelled");
        expect(await store.readRunMeta(owner, "r1")).toMatchObject({
          disk_bytes: 1234,
          disk_measured_at: "2026-01-02T00:00:00.000Z",
          slimmed_at: "2026-01-03T00:00:00.000Z",
          cancel_reason: "too slow",
          status: "cancelled",
        });
        expect((await store.listRuns(owner))[0]).toMatchObject({
          disk_bytes: 1234,
          slimmed_at: "2026-01-03T00:00:00.000Z",
          cancel_reason: "too slow",
        });
      });

      it("deletes every run-scoped row and leaves other runs alone", async () => {
        const policy: FeedbackLoopConfig = { target: "a", max_replays: 1, on_max_replays: "wait_for_human", replay_session: "resume" };
        for (const runId of ["r1", "r2"]) {
          await create({ runId, submission: { key: `s-${runId}`, requestHash: "h" } });
          await store.createStageExecution(owner, runId, "a");
          await store.appendStageEvent(owner, runId, "a", { event: "started" });
          await store.writeEnvelope(owner, runId, "a", envelope("x"));
          await store.upsertVerificationCheckResult(owner, runId, "a", { check_id: "c", check_type: "command", status: "passed" });
          await store.createFeedbackLoop(owner, runId, { loop_id: "L", source_stage_id: "a", source_attempt: 1, policy });
          await store.createFeedbackReplay(owner, runId, {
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
          await store.createFeedbackReplayStagePass(owner, runId, { replay_id: "R", stage_id: "a", stage_attempt: 2, session_mode: "resume" });
          await store.createForkGeneration(owner, runId, { generation_id: "G", replay_id: "R", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: [] });
        }
        await store.deleteRun(owner, "r1");
        expect(await store.readRunIdentity(owner, "r1")).toBeUndefined();
        await expect(store.readRun(owner, "r1")).rejects.toThrow("Run not found: r1");
        expect(await store.getRunBySubmission(owner, "s-r1")).toBeNull();
        expect(await store.listStageEvents(owner, "r1", "a")).toEqual([]);
        expect(await store.listStageExecutions(owner, "r1", "a")).toEqual([]);
        expect(await store.listVerificationCheckResults(owner, "r1", "a")).toEqual([]);
        expect((await store.listRuns(owner)).map((r) => r.run_id)).toEqual(["r2"]);

        // The id can be used again, with nothing left over from the deleted run.
        await create({ runId: "r1" });
        expect(await store.countStageAttempts(owner, "r1", "a")).toBe(0);
        expect(await store.listFeedbackLoops(owner, "r1")).toEqual([]);
        expect(await store.listForkGenerations(owner, "r1")).toEqual([]);
        await expect(store.getFeedbackReplay(owner, "r1", "R")).rejects.toThrow("Feedback replay not found");
        await store.createFeedbackLoop(owner, "r1", { loop_id: "L", source_stage_id: "a", source_attempt: 1, policy });
        expect(await store.listFeedbackReplays(owner, "r1", "L")).toEqual([]);
        expect((await store.readRun(owner, "r1")).stages).toEqual([]);

        expect((await store.readRun(owner, "r2")).stages[0]?.envelope?.summary).toBe("x");
        expect(await store.listFeedbackLoops(owner, "r2")).toHaveLength(1);
        expect(await store.listFeedbackReplayStagePasses(owner, "r2", "R")).toHaveLength(1);
        expect(await store.listForkGenerations(owner, "r2", { replayId: "R" })).toHaveLength(1);
      });
    });

    describe("projects and triggers", () => {
      it("registers existing project directories once", async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "sf-runstore-conf-"));
        try {
          const key = await store.ensureProject(owner, dir);
          expect(await store.ensureProject(owner, dir)).toBe(key);
          expect(await store.listRegisteredProjects(owner)).toEqual([key]);
          await expect(store.ensureProject(owner, path.join(dir, "missing"))).rejects.toThrow("project_root does not exist");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it("upserts, fires and lists triggers", async () => {
        const created = await store.upsertTrigger(owner, { id: "t2", definitionRef: "a.trigger.yaml", enabled: true });
        expect(created).toMatchObject({ id: "t2", definition_ref: "a.trigger.yaml", enabled: true });
        expect(created.last_fired_at).toBeUndefined();
        await store.upsertTrigger(owner, { id: "t1", definitionRef: "b.trigger.yaml", enabled: false });
        const updated = await store.upsertTrigger(owner, { id: "t2", definitionRef: "c.trigger.yaml", enabled: false });
        expect(updated).toMatchObject({ definition_ref: "c.trigger.yaml", enabled: false, created_at: created.created_at });
        expect((await store.listTriggers(owner)).map((t) => t.id)).toEqual(["t1", "t2"]);
        expect(await store.getTrigger(owner, "nope")).toBeNull();

        await store.recordTriggerFired(owner, "t2", "run-a");
        await store.recordTriggerFired(owner, "t2", "run-b");
        await store.recordTriggerFired(owner, "t2", "run-c");
        expect((await store.getTrigger(owner, "t2"))?.last_run_id).toBe("run-c");
        expect((await store.listTriggerFires(owner, "t2", 2)).map((f) => f.run_id)).toEqual(["run-c", "run-b"]);
        expect(await store.listTriggerFires(owner, "t1", 10)).toEqual([]);
        await expect(store.recordTriggerFired(owner, "nope", "r")).rejects.toThrow("Trigger not found: nope");

        // A failed fire is listed with no run and an error code, and leaves last_run_id alone.
        await store.recordTriggerFireFailed(owner, "t2", { code: "trigger.revision_not_found", message: "no such revision" });
        const [failed, previous] = await store.listTriggerFires(owner, "t2", 2);
        expect(failed).toEqual({
          fired_at: failed!.fired_at,
          run_id: null,
          error_code: "trigger.revision_not_found",
          error: "no such revision",
        });
        expect(previous).toEqual({ fired_at: previous!.fired_at, run_id: "run-c" });
        expect((await store.getTrigger(owner, "t2"))?.last_run_id).toBe("run-c");

        await store.setTriggerNextRun(owner, "t1", "2030-01-01T00:00:00.000Z");
        expect((await store.getTrigger(owner, "t1"))?.next_run_at).toBe("2030-01-01T00:00:00.000Z");
        await expect(store.setTriggerNextRun(owner, "nope", "x")).rejects.toThrow("Trigger not found: nope");
      });

      it("keeps adapter state per trigger and key", async () => {
        expect(await store.getTriggerAdapterState(owner, "t1", "cursor")).toBeNull();
        expect(await store.getTriggerAdapterStateMeta(owner, "t1", "cursor")).toBeNull();
        await store.setTriggerAdapterState(owner, "t1", "cursor", "a");
        await store.setTriggerAdapterState(owner, "t1", "cursor", "b");
        await store.setTriggerAdapterState(owner, "t2", "cursor", "z");
        expect(await store.getTriggerAdapterState(owner, "t1", "cursor")).toBe("b");
        expect((await store.getTriggerAdapterStateMeta(owner, "t1", "cursor"))?.value).toBe("b");
        expect(await store.getTriggerAdapterState(owner, "t2", "cursor")).toBe("z");
      });
    });

    describe("owner scope", () => {
      const other = ownerScope("tenant-b");
      const policy: FeedbackLoopConfig = {
        target: "a",
        max_replays: 2,
        on_max_replays: "wait_for_human",
        replay_session: "resume",
      };

      const replayInput = (replayId: string, replayNumber: number) => ({
        replay_id: replayId,
        loop_id: "L1",
        source_stage_id: "b",
        source_attempt: 1,
        target_stage_id: "a",
        replay_number: replayNumber,
        max_replays: 2,
        replay_session: "resume" as const,
        route_stage_ids: ["a"],
        feedback_envelope: envelope("again"),
      });

      /** A run of `owner` with a stage attempt, a check, an event, an envelope, a loop, a replay, a pass and a fork generation. */
      async function seedRun(runId: string): Promise<void> {
        await create({ runId, pipelineDag: linearCompatDagSnapshot(["a", "b"]), submission: { key: `sub-${runId}`, requestHash: "h" }, dispatchKey: `dk-${runId}` });
        await store.createStageExecution(owner, runId, "a");
        await store.upsertVerificationCheckResult(owner, runId, "a", { check_id: "c1", check_type: "command", status: "passed" });
        await store.appendStageEvent(owner, runId, "a", { event: "started" });
        await store.writeEnvelope(owner, runId, "a", envelope("done"));
        await store.createFeedbackLoop(owner, runId, { loop_id: "L1", source_stage_id: "b", source_attempt: 1, policy });
        await store.createFeedbackReplay(owner, runId, replayInput("R1", 1));
        await store.createFeedbackReplayStagePass(owner, runId, { replay_id: "R1", stage_id: "a", stage_attempt: 2, session_mode: "resume" });
        await store.createForkGeneration(owner, runId, { generation_id: "G1", fork_parent_stage_id: "a", generation_number: 1, clone_stage_ids: [] });
      }

      /** Every call that takes a run id and fails for a missing run, made as `as` on run `runId`. */
      function runCalls(as: OwnerScope, runId: string): Array<[string, () => Promise<unknown>]> {
        const at = "2026-01-01T00:00:00.000Z";
        return [
          ["readRunMeta", () => store.readRunMeta(as, runId)],
          ["readRun", () => store.readRun(as, runId)],
          ["readTaskYaml", () => store.readTaskYaml(as, runId)],
          ["readPipelineBody", () => store.readPipelineBody(as, runId)],
          ["updateRunStatus", () => store.updateRunStatus(as, runId, "failed")],
          ["tryUpdateRunStatus", () => store.tryUpdateRunStatus(as, runId, "failed", "running")],
          ["patchRunWorkspaceBinding", () => store.patchRunWorkspaceBinding(as, runId, { ref: "x" })],
          ["appendConfigOrigins", () => store.appendConfigOrigins(as, runId, [{ name: "m", origin: "workspace" }])],
          ["setCancelReason", () => store.setCancelReason(as, runId, "x")],
          ["setRunDiskUsage", () => store.setRunDiskUsage(as, runId, 1, at)],
          ["setSlimmedAt", () => store.setSlimmedAt(as, runId, at)],
          ["markSlimmedIndexedArtifacts", () => store.markSlimmedIndexedArtifacts(as, runId, 1, at)],
          ["restorePresentSlimmedIndexedArtifacts", () => store.restorePresentSlimmedIndexedArtifacts(as, runId, [])],
          ["updateRunManifest", () => store.updateRunManifest(as, runId, {})],
          ["updatePipelineDag", () => store.updatePipelineDag(as, runId, linearCompatDagSnapshot(["a"]))],
          ["ensureStageWorkspace", () => store.ensureStageWorkspace(as, runId, "a")],
          ["ensureAttemptWorkspace", () => store.ensureAttemptWorkspace(as, runId, "a", 1)],
          ["createStageExecution", () => store.createStageExecution(as, runId, "a")],
          ["getStageExecution", () => store.getStageExecution(as, runId, "a", 1)],
          ["updateStageExecution", () => store.updateStageExecution(as, runId, "a", 1, { status: "failed" })],
          ["upsertVerificationCheckResult", () => store.upsertVerificationCheckResult(as, runId, "a", { check_id: "c1", check_type: "command", status: "failed" })],
          ["writeEnvelope", () => store.writeEnvelope(as, runId, "a", envelope("theirs"))],
          ["readEnvelope", () => store.readEnvelope(as, runId, "a")],
          ["appendStageEvent", () => store.appendStageEvent(as, runId, "a", { event: "failed", reason: "x" })],
          ["createFeedbackLoop", () => store.createFeedbackLoop(as, runId, { loop_id: "L2", source_stage_id: "b", source_attempt: 1, policy })],
          ["getFeedbackLoop", () => store.getFeedbackLoop(as, runId, "L1")],
          ["listFeedbackLoops", () => store.listFeedbackLoops(as, runId)],
          ["updateFeedbackLoop", () => store.updateFeedbackLoop(as, runId, "L1", { state: "completed" })],
          ["createFeedbackReplay", () => store.createFeedbackReplay(as, runId, replayInput("R2", 2))],
          ["getFeedbackReplay", () => store.getFeedbackReplay(as, runId, "R1")],
          ["listFeedbackReplays", () => store.listFeedbackReplays(as, runId, "L1")],
          ["updateFeedbackReplay", () => store.updateFeedbackReplay(as, runId, "R1", { status: "completed" })],
          ["createFeedbackReplayStagePass", () => store.createFeedbackReplayStagePass(as, runId, { replay_id: "R1", stage_id: "b", stage_attempt: 2, session_mode: "resume" })],
          ["listFeedbackReplayStagePasses", () => store.listFeedbackReplayStagePasses(as, runId, "R1")],
          ["updateFeedbackReplayStagePass", () => store.updateFeedbackReplayStagePass(as, runId, "R1", "a", { status: "succeeded" })],
          ["createForkGeneration", () => store.createForkGeneration(as, runId, { generation_id: "G2", fork_parent_stage_id: "a", generation_number: 2, clone_stage_ids: [] })],
          ["listForkGenerations", () => store.listForkGenerations(as, runId)],
          ["updateForkGeneration", () => store.updateForkGeneration(as, runId, "G1", { status: "completed" })],
          ["deleteRun", () => store.deleteRun(as, runId)],
        ];
      }

      it("answers another owner's run as Run not found on every call that fails for a missing run", async () => {
        await seedRun("r1");
        const before = await store.readRun(owner, "r1");
        for (const [name, call] of runCalls(other, "r1")) {
          await expect(call().then(() => name), name).rejects.toThrow("Run not found: r1");
        }
        for (const [name, call] of runCalls(owner, "missing")) {
          await expect(call(), name).rejects.toThrow();
        }
        expect(await store.readRun(owner, "r1")).toEqual(before);
      });

      it("reads another owner's run as empty wherever a missing run reads empty", async () => {
        await seedRun("r1");
        expect(await store.readRunIdentity(other, "r1")).toBeUndefined();
        expect(await store.readRunOrigin(other, "r1")).toBeNull();
        expect(await store.listStageExecutions(other, "r1", "a")).toEqual([]);
        expect(await store.getLatestStageExecution(other, "r1", "a")).toBeNull();
        expect(await store.countStageAttempts(other, "r1", "a")).toBe(0);
        expect(await store.listVerificationCheckResults(other, "r1", "a")).toEqual([]);
        expect(await store.listStageEvents(other, "r1", "a")).toEqual([]);
        await store.markIndexedArtifactsExpired(other, "r1", "run_deleted", "2026-01-01T00:00:00.000Z");
        expect(await store.readRunIdentity(owner, "r1")).toMatchObject({ pipelineId: "p" });
        expect(await store.listStageExecutions(owner, "r1", "a")).toHaveLength(1);
        expect(await store.listStageEvents(owner, "r1", "a")).toHaveLength(1);
        expect(await store.getRunBySubmission(other, "sub-r1")).toBeNull();
        expect(await store.getRunBySubmission(owner, "sub-r1")).toMatchObject({ runId: "r1" });
        expect(await store.findRunByDispatchKey?.(other, "dk-r1")).toBeUndefined();
        expect(await store.findRunByDispatchKey?.(owner, "dk-r1")).toMatchObject({ runId: "r1" });
        expect((await store.readRunOwnerAllOwners("r1"))?.id).toBe(LOCAL_OWNER.id);
        expect(await store.readRunOwnerAllOwners("missing")).toBeUndefined();
      });

      it("stamps and expires a run's indexed artifacts in the artifact store it was given", async () => {
        if (store.setArtifactStore === undefined) return;
        await seedRun("r1");
        const artifacts = new MemoryArtifactStore();
        artifacts.seedArtifact(owner, artifactRow("k1", "note", { origin: "indexed", source_run_id: "r1", source_stage_id: "a", source_attempt: 1 }), [
          versionRow("k1", 1),
        ]);
        artifacts.seedArtifact(owner, artifactRow("k2", "other", { origin: "indexed", source_run_id: "r2", source_stage_id: "a", source_attempt: 1 }), [
          versionRow("k2", 1),
        ]);
        store.setArtifactStore(artifacts);
        const status = async (id: string) => (await artifacts.findArtifacts(owner, { artifactOwner: { kind: "stage", pipeline: "sales", stage: "report" }, id }))[0];
        await store.updateRunStatus(owner, "r1", "succeeded");
        expect((await status("note"))?.expires_at).not.toBeNull();
        expect((await status("other"))?.expires_at).toBeNull();
        await store.markIndexedArtifactsExpired(other, "r1", "run_deleted", "2026-01-01T00:00:00.000Z");
        expect((await status("note"))?.status).toBe("available");
        await store.markIndexedArtifactsExpired(owner, "r1", "run_deleted", "2026-01-01T00:00:00.000Z");
        expect(await status("note")).toMatchObject({ status: "expired", expired_reason: "run_deleted" });
        expect((await status("other"))?.status).toBe("available");
        store.setArtifactStore(undefined);
      });

      it("lists only the caller's runs, and every owner's from the sweep methods", async () => {
        await seedRun("mine");
        await tick();
        await create({ runId: "theirs", owner: other, pipelineDag: linearCompatDagSnapshot(["a"]) });
        await store.createStageExecution(other, "theirs", "a");
        await store.updateStageExecution(owner, "mine", "a", 1, { status: "interrupted" });
        await store.updateStageExecution(other, "theirs", "a", 1, { status: "interrupted" });
        const window = { since: "2000-01-01T00:00:00.000Z", until: "9999-12-31T00:00:00.000Z" };

        expect((await store.listRuns(owner)).map((r) => r.run_id)).toEqual(["mine"]);
        expect((await store.listRuns(other)).map((r) => r.run_id)).toEqual(["theirs"]);
        expect(await store.listRunStatRows(owner, window)).toHaveLength(1);
        expect(await store.listRunStatRows(ownerScope("nobody"), window)).toEqual([]);
        expect((await store.listRunOverviewRows(other, window.since)).map((r) => r.run_id)).toEqual(["theirs"]);
        expect((await store.listInterruptedStageExecutions(owner)).map((e) => e.run_id)).toEqual(["mine"]);
        expect((await store.listInterruptedStageExecutions(other)).map((e) => e.run_id)).toEqual(["theirs"]);

        expect((await store.listRunsAllOwners()).map(({ owner: o, row }) => [o.id, row.run_id])).toEqual([
          ["tenant-b", "theirs"],
          [LOCAL_OWNER.id, "mine"],
        ]);
        expect(
          (await store.listInterruptedStageExecutionsAllOwners()).map(({ owner: o, row }) => [o.id, row.run_id]),
        ).toEqual([
          [LOCAL_OWNER.id, "mine"],
          ["tenant-b", "theirs"],
        ]);
      });

      it("keeps triggers, their fires and adapter state per owner", async () => {
        await store.upsertTrigger(owner, { id: "t1", definitionRef: "a.trigger.yaml", enabled: true });
        expect(await store.getTrigger(other, "t1")).toBeNull();
        expect(await store.listTriggers(other)).toEqual([]);
        await expect(store.recordTriggerFired(other, "t1", "r")).rejects.toThrow("Trigger not found: t1");
        await expect(store.setTriggerNextRun(other, "t1", "2030-01-01T00:00:00.000Z")).rejects.toThrow("Trigger not found: t1");

        // The same id under another owner is that owner's own trigger.
        const theirs = await store.upsertTrigger(other, { id: "t1", definitionRef: "b.trigger.yaml", enabled: false });
        expect(theirs).toMatchObject({ id: "t1", definition_ref: "b.trigger.yaml", enabled: false });
        expect((await store.getTrigger(owner, "t1"))?.definition_ref).toBe("a.trigger.yaml");
        expect((await store.listTriggers(other)).map((t) => t.definition_ref)).toEqual(["b.trigger.yaml"]);
        await store.setTriggerNextRun(other, "t1", "2030-01-01T00:00:00.000Z");
        expect((await store.getTrigger(owner, "t1"))?.next_run_at).toBeUndefined();

        await store.recordTriggerFired(owner, "t1", "run-a");
        await store.recordTriggerFireFailed(other, "t1", { code: "x", message: "y" });
        expect((await store.listTriggerFires(owner, "t1", 10)).map((f) => f.run_id)).toEqual(["run-a"]);
        expect((await store.listTriggerFires(other, "t1", 10)).map((f) => f.error_code)).toEqual(["x"]);

        await store.setTriggerAdapterState(owner, "t1", "cursor", "mine");
        await store.setTriggerAdapterState(other, "t1", "cursor", "theirs");
        expect(await store.getTriggerAdapterState(owner, "t1", "cursor")).toBe("mine");
        expect((await store.getTriggerAdapterStateMeta(other, "t1", "cursor"))?.value).toBe("theirs");
      });

      it("keeps dispatch keys and submission keys per owner", async () => {
        const mine = await create({ runId: "mine", dispatchKey: "dk", submission: { key: "sub", requestHash: "h1" } });
        expect(mine).toMatchObject({ runId: "mine", created: true });
        const theirs = await create({ runId: "theirs", owner: other, dispatchKey: "dk", submission: { key: "sub", requestHash: "h2" } });
        expect(theirs).toMatchObject({ runId: "theirs", created: true });
        expect((await store.readRunMeta(other, "theirs")).ownerScope).toBe("tenant-b");
        expect(await store.findRunByDispatchKey?.(owner, "dk")).toMatchObject({ runId: "mine" });
        expect(await store.findRunByDispatchKey?.(other, "dk")).toMatchObject({ runId: "theirs" });
        expect(await store.getRunBySubmission(owner, "sub")).toEqual({ key: "sub", requestHash: "h1", runId: "mine" });
        expect(await store.getRunBySubmission(other, "sub")).toEqual({ key: "sub", requestHash: "h2", runId: "theirs" });
        expect(await create({ runId: "again", owner: other, dispatchKey: "dk" })).toMatchObject({ runId: "theirs", created: false });
        await expect(create({ runId: "dup", submission: { key: "sub", requestHash: "h1" } })).rejects.toBeInstanceOf(RunSubmissionExistsError);
      });

      it("keeps registered projects per owner", async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "sf-runstore-conf-"));
        try {
          const key = await store.ensureProject(owner, dir);
          expect(await store.listRegisteredProjects(owner)).toEqual([key]);
          expect(await store.listRegisteredProjects(other)).toEqual([]);
          expect(await store.ensureProject(other, dir)).toBe(key);
          expect(await store.listRegisteredProjects(other)).toEqual([key]);
          const all = (await store.listRegisteredProjectsAllOwners())
            .filter(({ row }) => row === key)
            .map(({ owner: o, row }) => [o.id, row]);
          expect(all).toEqual([[owner.id, key], [other.id, key]].sort((a, b) => a[0]!.localeCompare(b[0]!)));

          // Removing one owner's registration keeps the other's, and a folder gone from disk can still be removed.
          expect(await store.removeProject(owner, key)).toBe(true);
          expect(await store.removeProject(owner, key)).toBe(false);
          expect(await store.listRegisteredProjects(owner)).toEqual([]);
          expect(await store.listRegisteredProjects(other)).toEqual([key]);
          await rm(dir, { recursive: true, force: true });
          expect(await store.removeProject(other, key)).toBe(true);
          expect((await store.listRegisteredProjectsAllOwners()).filter(({ row }) => row === key)).toEqual([]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it("removes only the registration named, when a registered folder was replaced by a symlink", async () => {
        const base = await realpath(await mkdtemp(path.join(tmpdir(), "sf-runstore-conf-alias-")));
        try {
          const a = path.join(base, "a");
          const b = path.join(base, "b");
          const c = path.join(base, "c");
          const d = path.join(base, "d");
          for (const dir of [a, b, c, d]) await mkdir(dir);
          const keyA = await store.ensureProject(owner, a);
          const keyB = await store.ensureProject(owner, b);
          const keyC = await store.ensureProject(owner, c);
          await rm(a, { recursive: true });
          await symlink(b, a);
          await rm(c, { recursive: true });
          await symlink(d, c);
          // Named exactly as stored: only that one goes, not the folder it now points to.
          expect(await store.removeProject(owner, keyA)).toBe(true);
          expect(await store.listRegisteredProjects(owner)).toEqual([keyB, keyC].sort());
          // Named by where it now points (as the catalog lists it), with nothing stored there: the stored one goes.
          expect(await store.removeProject(owner, d)).toBe(true);
          expect(await store.listRegisteredProjects(owner)).toEqual([keyB]);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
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
