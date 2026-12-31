import { describe, expect, it } from "vitest";
import type { PendingPrompt, RunDetail, StageSnapshot } from "../api";
import { resolveRunWorkspace, type OperatorSelection } from "./resolveRunWorkspace";

const draft = "stages/draft/attempts/1/artifacts/draft.md";

function stage(overrides: Partial<StageSnapshot> & Pick<StageSnapshot, "stage_id">): StageSnapshot {
  return { status: "succeeded", events: [], envelope: null, artifacts: [], attempt_count: 1, ...overrides };
}

function detail(stages: StageSnapshot[], overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    run_id: "run-1",
    pipeline_id: "pipe",
    status: "running",
    created_at: "2026-08-18T00:00:00.000Z",
    task_yaml: "goal: test",
    stages,
    pipeline_track: { nodes: [], edges: [] },
    feedback_loops: [],
    ...overrides,
  };
}

const fresh: OperatorSelection = { previousStageId: null, userPicked: false, drawerStageId: null };

function prompt(path: string): PendingPrompt {
  return { kind: "artifact_backed", id: "p", message: "Approve?", artifacts: [path] };
}

const open = (run: RunDetail, path: string, selection: OperatorSelection = fresh) =>
  resolveRunWorkspace({ kind: "artifact", path }, run, selection);

describe("finding an artifact's stage when stages list no artifacts", () => {
  it("uses the paths in a waiting stage's pending prompt", () => {
    const run = detail(
      [
        stage({ stage_id: "draft", status: "waiting_for_input", pending_prompt: prompt("draft.md") }),
        stage({ stage_id: "adapt", status: "pending" }),
      ],
      { waiting_stage_id: "draft" },
    );
    const workspace = open(run, "draft.md");
    expect(workspace.selectedStageId).toBe("draft");
    expect(workspace.kind).toBe("artifact");
    expect(workspace.showDecide).toBe(true);
  });

  it("uses the stage id in a stages/<id>/ path", () => {
    const run = detail([stage({ stage_id: "draft" }), stage({ stage_id: "adapt" })]);
    expect(open(run, draft).selectedStageId).toBe("draft");
  });

  it("keeps the current stage when no stage can be found", () => {
    const run = detail([stage({ stage_id: "draft" }), stage({ stage_id: "adapt", status: "running" })]);
    expect(open(run, "ghost.md", { ...fresh, previousStageId: "draft" }).selectedStageId).toBe("draft");
    expect(open(run, "ghost.md").selectedStageId).toBe("adapt");
    expect(open(run, "stages/nope/x.md").selectedStageId).toBe("adapt");
  });

  it("keeps the gate's stage when it asks about an earlier stage's file", () => {
    const run = detail(
      [
        stage({ stage_id: "draft", artifacts: [draft] }),
        stage({ stage_id: "review", status: "waiting_for_input", pending_prompt: prompt(draft) }),
      ],
      { waiting_stage_id: "review" },
    );
    expect(open(run, draft).selectedStageId).toBe("review");
    expect(open(run, draft, { ...fresh, previousStageId: "review" }).selectedStageId).toBe("review");
    expect(open(run, draft, { ...fresh, previousStageId: "draft" }).selectedStageId).toBe("draft");
  });
});
