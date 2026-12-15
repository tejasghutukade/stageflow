import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPipeline } from "../src/config/loadPipeline.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunDetail, RunMeta, RunSummary, StageSnapshot } from "../src/runstore/port.js";
import { deriveStatusFromStages } from "../src/runstore/port.js";
import { buildPipelineDagSnapshotFromLoaded } from "../src/runstore/pipelineDagSnapshot.js";
import {
  overlayPlannedStages,
  projectRunDetail,
  projectRunSummary,
} from "../src/runstore/runProjection.js";
import { syncRunStatusFromStages } from "../src/runtime/stageRecovery.js";
import { pipelinePath } from "./helpers/fixturePaths.js";
import { seedDiamondRun } from "./helpers/seedDiamondRun.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function meta(extra: Partial<RunMeta> = {}): RunMeta {
  return {
    run_id: "run-1",
    pipeline_id: "docs-only",
    created_at: "2026-08-18T00:00:00.000Z",
    task_id: "t",
    updated_at: "2026-08-18T00:00:01.000Z",
    status: "succeeded",
    ...extra,
  };
}

function snap(
  stage_id: string,
  status: StageSnapshot["status"],
  extra: Partial<StageSnapshot> = {},
): StageSnapshot {
  return {
    stage_id,
    status,
    events: [],
    envelope: null,
    artifacts: [],
    ...extra,
  };
}

function triage(run: RunSummary | RunDetail) {
  return {
    status: run.status,
    waiting_stage_id: run.waiting_stage_id,
    waiting_stage_ids: run.waiting_stage_ids,
    waiting_summary: run.waiting_summary,
    waiting_kind: run.waiting_kind,
    waiting_prompt_id: run.waiting_prompt_id,
    waiting_artifacts: run.waiting_artifacts,
    waiting_questions: run.waiting_questions,
    failed_stage_id: run.failed_stage_id,
    failed_reason: run.failed_reason,
  };
}

describe("run projection", () => {
  it("overlay stamps definition_id from DAG nodes onto synthetics", () => {
    const dag = {
      stage_ids: ["detect", "author-diagrams", "collect"],
      roots: ["detect"],
      childrenOf: { detect: ["author-diagrams"], "author-diagrams": ["collect"] },
      nodes: [
        {
          id: "detect",
          needs: null,
          ancestors: [],
          stageIndex: 0,
          definition_id: "detect",
        },
        {
          id: "author-diagrams",
          needs: "detect",
          ancestors: ["detect"],
          stageIndex: 1,
          definition_id: "author-diagrams",
        },
        {
          id: "collect",
          needs: "author-diagrams",
          ancestors: ["detect", "author-diagrams"],
          stageIndex: 2,
          definition_id: "collect",
        },
      ],
    };
    const overlay = overlayPlannedStages(dag.stage_ids, [], dag);
    expect(overlay.map((s) => [s.stage_id, s.definition_id])).toEqual([
      ["detect", "detect"],
      ["author-diagrams", "author-diagrams"],
      ["collect", "collect"],
    ]);
    const existing = overlayPlannedStages(
      dag.stage_ids,
      [snap("detect", "succeeded")],
      dag,
    );
    expect(existing[0]?.definition_id).toBe("detect");
    expect(existing[1]?.status).toBe("pending");
    expect(existing[1]?.definition_id).toBe("author-diagrams");
  });

  it("projects waiting_stage_ids for multiple simultaneous waiters", () => {
    const stages = [
      snap("clarify", "succeeded"),
      snap("branch-a", "waiting_for_input", {
        pending_prompt: {
          kind: "free_text",
          id: "prompt-a",
          message: "Question for branch A?",
        },
      }),
      snap("branch-b", "waiting_for_input", {
        pending_prompt: {
          kind: "free_text",
          id: "prompt-b",
          message: "Question for branch B?",
        },
      }),
    ];
    const summary = projectRunSummary(meta(), stages);
    expect(summary.waiting_stage_id).toBe("branch-a");
    expect(summary.waiting_stage_ids).toEqual(["branch-a", "branch-b"]);
    expect(summary.waiting_summary).toBe("Question for branch A?");
    expect(summary.stages).toEqual([
      { id: "clarify", status: "succeeded" },
      { id: "branch-a", status: "waiting_for_input" },
      { id: "branch-b", status: "waiting_for_input" },
    ]);
  });

  it("omits waiting_stage_ids when no stages are waiting", () => {
    const stages = [snap("clarify", "succeeded")];
    const summary = projectRunSummary(meta(), stages);
    expect(summary.waiting_stage_id).toBeUndefined();
    expect(summary.waiting_stage_ids).toBeUndefined();
  });

  it("projects free_text waiting fields and running status on summary and detail", () => {
    const stages = [
      snap("clarify", "waiting_for_input", {
        pending_prompt: {
          kind: "free_text",
          id: "prompt-1",
          message: "What should the module name be?",
        },
      }),
    ];
    const summary = projectRunSummary(meta(), stages);
    const detail = projectRunDetail(meta(), stages, "id: t\ngoal: wait\n");

    expect(summary.status).toBe("running");
    expect(detail.status).toBe("running");
    expect(summary.waiting_stage_id).toBe("clarify");
    expect(summary.waiting_stage_ids).toEqual(["clarify"]);
    expect(summary.waiting_summary).toBe("What should the module name be?");
    expect(summary.waiting_kind).toBe("free_text");
    expect(summary.waiting_prompt_id).toBe("prompt-1");
    expect(summary.stages).toEqual([{ id: "clarify", status: "waiting_for_input" }]);
    expect(triage(detail)).toEqual(triage(summary));
    expect(detail.task_yaml).toBe("id: t\ngoal: wait\n");
    expect(detail.stages).toEqual(stages);
  });

  it("projects artifact_backed waiting_artifacts on both shapes", () => {
    const stages = [
      snap("review", "waiting_for_input", {
        pending_prompt: {
          kind: "artifact_backed",
          id: "ab-1",
          message: "Accept this plan?",
          artifacts: ["stages/review/attempts/1/artifacts/plan.md"],
        },
      }),
    ];
    const summary = projectRunSummary(meta(), stages);
    const detail = projectRunDetail(meta(), stages, "id: t\ngoal: plan\n");
    expect(summary.status).toBe("running");
    expect(summary.waiting_stage_id).toBe("review");
    expect(summary.waiting_kind).toBe("artifact_backed");
    expect(summary.waiting_prompt_id).toBe("ab-1");
    expect(summary.waiting_artifacts).toEqual(["stages/review/attempts/1/artifacts/plan.md"]);
    expect(triage(detail)).toEqual(triage(summary));
  });

  it("projects multi_question waiting_questions on both shapes", () => {
    const stages = [
      snap("done", "succeeded"),
      snap("ask", "waiting_for_input", {
        pending_prompt: {
          kind: "multi_question",
          id: "mq",
          questions: [
            { kind: "free_text", id: "q1", message: "Name the module?" },
            { kind: "confirm", id: "q2", message: "Ship it?" },
          ],
        },
      }),
    ];
    const summary = projectRunSummary(meta(), stages);
    const detail = projectRunDetail(meta(), stages, "id: t\ngoal: ask\n");
    expect(summary.status).toBe("running");
    expect(summary.waiting_stage_id).toBe("ask");
    expect(summary.waiting_summary).toBe("Name the module?");
    expect(summary.waiting_kind).toBe("multi_question");
    expect(summary.waiting_prompt_id).toBe("mq");
    expect(summary.waiting_questions).toEqual(["Name the module?", "Ship it?"]);
    expect(summary.stages).toEqual([
      { id: "done", status: "succeeded" },
      { id: "ask", status: "waiting_for_input" },
    ]);
    expect(triage(detail)).toEqual(triage(summary));
  });

  it("projects first failed stage and last failed reason on both shapes", () => {
    const stages = [
      snap("clarify", "succeeded"),
      snap("verify", "failed", {
        events: [
          { event: "started" },
          { event: "failed", reason: "first" },
          { event: "failed", reason: "envelope payload failed schema" },
        ],
      }),
    ];
    const summary = projectRunSummary(meta({ status: "running" }), stages);
    const detail = projectRunDetail(meta({ status: "running" }), stages, "id: t\ngoal: fail\n");
    expect(summary.status).toBe("failed");
    expect(summary.failed_stage_id).toBe("verify");
    expect(summary.failed_reason).toBe("envelope payload failed schema");
    expect(summary.waiting_stage_id).toBeUndefined();
    expect(triage(detail)).toEqual(triage(summary));
  });

  it("uses persisted meta.status when there are no stages", () => {
    expect(projectRunSummary(meta({ status: "succeeded" }), []).status).toBe(
      "succeeded",
    );
    expect(projectRunDetail(meta({ status: "failed" }), [], "id: t\n").status).toBe(
      "failed",
    );
    expect(projectRunSummary(meta({ status: undefined }), []).status).toBe(
      "created",
    );
  });

  it("derives status from stages and ignores persisted meta.status", () => {
    const waiting = [snap("clarify", "waiting_for_input")];
    expect(projectRunSummary(meta({ status: "succeeded" }), waiting).status).toBe(
      "running",
    );
    expect(
      projectRunDetail(meta({ status: "failed" }), waiting, "id: t\n").status,
    ).toBe("running");

    const succeeded = [snap("clarify", "succeeded")];
    expect(projectRunSummary(meta({ status: "running" }), succeeded).status).toBe(
      "succeeded",
    );
  });

  it("returns identical summaries and details from the same meta and stages", () => {
    const stages = [
      snap("review", "waiting_for_input", {
        pending_prompt: {
          kind: "artifact_backed",
          id: "ab-1",
          message: "Accept this plan?",
          artifacts: ["stages/review/attempts/1/artifacts/plan.md"],
        },
      }),
    ];
    const input = meta();
    const yaml = "id: t\ngoal: same\n";
    expect(projectRunSummary(input, stages)).toEqual(
      projectRunSummary(input, stages),
    );
    expect(projectRunDetail(input, stages, yaml)).toEqual(
      projectRunDetail(input, stages, yaml),
    );
  });

  it("projects pipeline_track as linear chain during beta running", async () => {
    const owned = path.join(fixtures, "pipeline-owned");
    const loaded = await loadPipeline(
      path.join(owned, "include-merge/main.pipeline.yaml"),
    );
    const dag = buildPipelineDagSnapshotFromLoaded(loaded);
    const stages = [
      snap("gate", "succeeded"),
      snap("finish", "running"),
    ];
    const detail = projectRunDetail(meta(), stages, "id: t\n", dag);
    expect(detail.stages.map((s) => s.stage_id)).toEqual(["gate", "finish"]);
    expect(detail.pipeline_track.nodes.map((n) => n.stage_id)).toEqual([
      "gate",
      "finish",
    ]);
    expect(detail.pipeline_track.edges).toEqual([{ from: "gate", to: "finish" }]);
    expect(
      detail.pipeline_track.nodes.find((n) => n.stage_id === "finish")?.readiness,
    ).toBe("running");
  });

  it("preserves per-stage pending_prompt for multi-wait detail", () => {
    const stages = [
      snap("clarify", "succeeded"),
      snap("branch-a", "waiting_for_input", {
        pending_prompt: {
          kind: "free_text",
          id: "prompt-a",
          message: "Question for branch A?",
        },
      }),
      snap("branch-b", "waiting_for_input", {
        pending_prompt: {
          kind: "free_text",
          id: "prompt-b",
          message: "Question for branch B?",
        },
      }),
    ];
    const detail = projectRunDetail(meta(), stages, "id: t\n");
    expect(detail.waiting_stage_ids).toEqual(["branch-a", "branch-b"]);
    expect(detail.stages[1]?.pending_prompt?.message).toBe(
      "Question for branch A?",
    );
    expect(detail.stages[2]?.pending_prompt?.message).toBe(
      "Question for branch B?",
    );
    expect(detail.pipeline_track.nodes).toHaveLength(3);
  });

  it("returns succeeded when meta is succeeded and pending stages are fork-skipped with no active stage", () => {
    const stages = [
      snap("clarify", "succeeded"),
      snap("design-doc", "succeeded"),
      snap("implementation-plan", "pending"),
      snap("join-doc", "pending"),
    ];
    const summary = projectRunSummary(meta({ status: "succeeded" }), stages);
    expect(summary.status).toBe("succeeded");
  });

  it("does not apply fork-skipped guard when an active stage is present", () => {
    const stages = [
      snap("clarify", "running"),
      snap("design-doc", "pending"),
      snap("implementation-plan", "pending"),
    ];
    const summary = projectRunSummary(meta({ status: "succeeded" }), stages);
    expect(summary.status).toBe("running");
  });

  it("projects locator paths from meta", () => {
    const pipeline_path = "/abs/pipeline.yaml";
    const task_path = "/abs/task.yaml";
    const project_root = "/abs/project";
    const summary = projectRunSummary(
      meta({ pipeline_path, task_path, project_root }),
      [],
    );
    expect(summary.pipeline_path).toBe(pipeline_path);
    expect(summary.task_path).toBe(task_path);
    expect(summary.project_root).toBe(project_root);
  });

  it("projects unbound / checkout / repository binding shapes", () => {
    const unboundSummary = projectRunSummary(meta(), []);
    expect(unboundSummary.binding).toEqual({ kind: "unbound" });
    expect(unboundSummary.binding).not.toHaveProperty("checkout_root");
    expect(unboundSummary.binding).not.toHaveProperty("run_branch");

    const checkoutMeta = meta({
      checkout_root: "/Users/me/work/acme",
      resolved_sha: "abc123",
    });
    const checkoutSummary = projectRunSummary(checkoutMeta, []);
    expect(checkoutSummary.binding).toEqual({
      kind: "checkout",
      resolved_sha: "abc123",
    });
    expect(checkoutSummary.binding).not.toHaveProperty("checkout_root");
    expect(checkoutSummary.binding).not.toHaveProperty("run_branch");
    const checkoutDetail = projectRunDetail(checkoutMeta, [], "id: t\n");
    expect(checkoutDetail.binding).toEqual({
      kind: "checkout",
      resolved_sha: "abc123",
      checkout_root: "/Users/me/work/acme",
    });

    const repoMeta = meta({
      repository: "acme/api",
      ref: "main",
      resolved_sha: "a".repeat(40),
      run_branch: "stageflow/run-1",
      checkout_root: "/data/worktrees/run-1",
    });
    const repoSummary = projectRunSummary(repoMeta, []);
    expect(repoSummary.binding).toEqual({
      kind: "repository",
      repository: "acme/api",
      ref: "main",
      resolved_sha: "a".repeat(40),
    });
    expect(repoSummary.binding).not.toHaveProperty("checkout_root");
    expect(repoSummary.binding).not.toHaveProperty("run_branch");
    const repoDetail = projectRunDetail(repoMeta, [], "id: t\n");
    expect(repoDetail.binding).toEqual({
      kind: "repository",
      repository: "acme/api",
      ref: "main",
      resolved_sha: "a".repeat(40),
      run_branch: "stageflow/run-1",
      checkout_root: "/data/worktrees/run-1",
    });
  });

  it("prefers repository kind over checkout_root when both are set", () => {
    const summary = projectRunSummary(
      meta({
        repository: "acme/api",
        ref: "main",
        checkout_root: "/data/worktrees/run-1",
      }),
      [],
    );
    expect(summary.binding.kind).toBe("repository");
  });

  it("diamond projectRunDetail pipeline_track has both inbound synthesize edges", async () => {
    const loaded = await loadPipeline(pipelinePath("diamond-fan-in"), {
      cwd: fixtures,
    });
    const dag = buildPipelineDagSnapshotFromLoaded(loaded);
    const stages = [
      snap("clarify", "succeeded"),
      snap("research", "succeeded"),
      snap("validation", "pending"),
      snap("synthesize", "pending"),
    ];
    const detail = projectRunDetail(meta({ status: "running" }), stages, "id: t\n", dag);
    expect(detail.pipeline_track.edges.filter((e) => e.to === "synthesize")).toEqual([
      { from: "research", to: "synthesize" },
      { from: "validation", to: "synthesize" },
    ]);
  });

  it("accepted failed parent does not fail a resolved diamond run", async () => {
    const loaded = await loadPipeline(pipelinePath("diamond-fan-in-accepted"), {
      cwd: fixtures,
    });
    const dag = buildPipelineDagSnapshotFromLoaded(loaded);
    const stages = [
      snap("clarify", "succeeded"),
      snap("research", "failed", {
        events: [{ event: "failed", reason: "research boom" }],
      }),
      snap("validation", "succeeded"),
      snap("synthesize", "succeeded"),
    ];
    expect(deriveStatusFromStages(stages, dag)).toBe("succeeded");
    const runMeta = meta({ status: "succeeded", pipeline_dag: dag });
    const summary = projectRunSummary(runMeta, stages);
    const detail = projectRunDetail(runMeta, stages, "id: t\n", dag);
    expect(summary.status).toBe("succeeded");
    expect(detail.status).toBe("succeeded");
    expect(summary.failed_stage_id).toBeUndefined();
    expect(detail.failed_stage_id).toBeUndefined();
  });

  it("unhandled parent failure still projects a failed diamond run", async () => {
    const loaded = await loadPipeline(pipelinePath("diamond-fan-in"), {
      cwd: fixtures,
    });
    const dag = buildPipelineDagSnapshotFromLoaded(loaded);
    const stages = [
      snap("clarify", "succeeded"),
      snap("research", "failed", {
        events: [{ event: "failed", reason: "research boom" }],
      }),
      snap("validation", "succeeded"),
      snap("synthesize", "skipped"),
    ];
    expect(deriveStatusFromStages(stages, dag)).toBe("failed");
    const runMeta = meta({ status: "failed", pipeline_dag: dag });
    const summary = projectRunSummary(runMeta, stages);
    const detail = projectRunDetail(runMeta, stages, "id: t\n", dag);
    expect(summary.status).toBe("failed");
    expect(detail.status).toBe("failed");
    expect(summary.failed_stage_id).toBe("research");
    expect(summary.failed_reason).toBe("research boom");
  });

  it("listRuns and readRun agree on accepted-failure succeeded status", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-proj-accepted-"));
    const store = createRunStore({ rootDir: root });
    const { runId } = await seedDiamondRun(
      store,
      "diamond-fan-in-accepted",
      {
        clarify: "succeeded",
        research: "failed",
        validation: "succeeded",
        synthesize: "succeeded",
      },
      "succeeded",
    );
    const summary = (await store.listRuns(LOCAL_OWNER)).find((r) => r.run_id === runId);
    const detail = await store.readRun(LOCAL_OWNER, runId);
    expect(summary?.status).toBe("succeeded");
    expect(detail.status).toBe("succeeded");
    expect(detail.stages.find((s) => s.stage_id === "research")?.status).toBe(
      "failed",
    );
  });

  it("listRuns and readRun agree on triage fields for the same events", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-proj-sqlite-"));
    const store = createRunStore({ rootDir: root });

    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: wait\n",
      taskId: "t",
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "operator_prompt",
      prompt: {
        kind: "free_text",
        id: "prompt-1",
        message: "What should the module name be?",
      },
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "waiting_for_input",
    });

    const summary = (await store.listRuns(LOCAL_OWNER)).find((r) => r.run_id === run.runId);
    const detail = await store.readRun(LOCAL_OWNER, run.runId);

    expect(summary).toBeDefined();
    expect(triage(detail)).toEqual(triage(summary!));
    expect(summary?.stages).toEqual([
      { id: "clarify", status: "waiting_for_input", attempt_count: 1 },
    ]);
  });
});

describe("syncRunStatusFromStages", () => {
  it("does not downgrade a succeeded run when fork-skipped stages have no store events", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-recovery-fork-"));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: test\n",
      taskId: "t",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "succeeded");
    await syncRunStatusFromStages(store, LOCAL_OWNER, run.runId);
    const runMeta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(runMeta.status).toBe("succeeded");
  });
});
