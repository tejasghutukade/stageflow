import { describe, expect, it } from "vitest";
import { cursorProviderSupport } from "../src/agent/cursorProvider.js";
import type { FeedbackLoopContext } from "../src/agent/port.js";
import {
  composeFeedbackResumePrompt,
  composeStagePiKickoffPrompt,
  composeStagePiSystemPrompt,
  composeStageUserPrompt,
} from "../src/agent/piAdapter.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import type { FeedbackLoopConfig } from "../src/types/pipeline.js";

function baseInput() {
  return {
    owner: LOCAL_OWNER,
    roots: buildStageRoots("/tmp/run-ws", "oss-plan-investigation"),
    stage: {
      id: "oss-plan-investigation",
      system_prompt: "plan",
      model: "anthropic/claude-sonnet-4-5",
    },
    task: { id: "t", goal: "plan investigation" },
    priorEnvelope: null,
  };
}

const feedbackLoopPolicy: FeedbackLoopConfig = {
  target: "plan",
  max_replays: 2,
  on_max_replays: "require_continue",
  replay_session: "resume",
};

function makeFeedbackLoopContext(
  overrides?: Partial<FeedbackLoopContext>,
): FeedbackLoopContext {
  return {
    loop_id: "loop-1",
    replay_id: "replay-1",
    source_stage_id: "review",
    target_stage_id: "plan",
    feedback_envelope: {
      status: "success",
      summary: "Please tighten the acceptance criteria",
      artifacts: ["stages/review/attempts/1/artifacts/notes.md"],
      feedback_loop: { action: "send_back", target: "plan" },
    },
    replay_number: 1,
    max_replays: 2,
    remaining_replays: 1,
    is_final_replay: false,
    replay_session: "resume",
    route_stage_ids: ["plan", "implement", "review"],
    ...overrides,
  };
}

describe("composeStageUserPrompt", () => {
  it("does not teach clonable successors or clone_forks", () => {
    const prompt = composeStageUserPrompt(
      baseInput(),
      "emit_stage_envelope",
    );
    expect(prompt).not.toContain("Clonable successors");
    expect(prompt).not.toContain("clone_forks");
  });

  it("priorEnvelopesByStage renders keyed aggregate instead of first-stage copy", () => {
    const prompt = composeStageUserPrompt(
      {
        ...baseInput(),
        priorEnvelopesByStage: {
          research: { status: "success", summary: "from-research", artifacts: [] },
          validation: { status: "success", summary: "from-validation", artifacts: [] },
        },
      },
      "emit_stage_envelope",
    );
    expect(prompt).toContain("Prior envelopes by stage (declaration order):");
    expect(prompt).toContain("from-research");
    expect(prompt).toContain("from-validation");
    expect(prompt).not.toContain("No prior envelope (first stage).");
    expect(prompt).not.toContain("clones, clone-list order");
  });

  it("feedback-loop sources are instructed to emit an action and their allowed targets", () => {
    const prompt = composeStageUserPrompt(
      { ...baseInput(), feedbackLoopEmitContext: feedbackLoopPolicy },
      "emit_stage_envelope",
    );
    expect(prompt).toContain("feedback_loop is required");
    expect(prompt).toContain("Allowed send_back target: plan");
    expect(prompt).toContain("cannot be combined with fork_choice");
  });

  it("feedbackLoopContext present → labelled Feedback Loop Context section", () => {
    const ctx = makeFeedbackLoopContext({ is_final_replay: true, remaining_replays: 0 });
    const prompt = composeStageUserPrompt(
      {
        ...baseInput(),
        sessionMode: "feedback_resume",
        feedbackLoopContext: ctx,
      },
      "emit_stage_envelope",
    );
    expect(prompt).toContain("Feedback Loop Context");
    expect(prompt).toContain("Session mode: feedback_resume (continuing the prior agent session)");
    expect(prompt).toContain("loop-1");
    expect(prompt).toContain("replay-1");
    expect(prompt).toContain('"is_final_replay": true');
    expect(prompt).toContain("Please tighten the acceptance criteria");
    const priorIdx = prompt.indexOf("No prior envelope");
    const feedbackIdx = prompt.indexOf("Feedback Loop Context");
    const artifactIdx = prompt.indexOf("Create factory stage artifacts");
    expect(priorIdx).toBeGreaterThanOrEqual(0);
    expect(feedbackIdx).toBeGreaterThan(priorIdx);
    expect(artifactIdx).toBeGreaterThan(feedbackIdx);
  });

  it("feedbackLoopContext with new_session names session mode", () => {
    const ctx = makeFeedbackLoopContext({ replay_session: "new_session" });
    const prompt = composeStageUserPrompt(
      {
        ...baseInput(),
        sessionMode: "new_session",
        feedbackLoopContext: ctx,
      },
      "emit_stage_envelope",
    );
    expect(prompt).toContain("Session mode: new_session (starting a fresh agent session)");
  });

  it("feedbackLoopContext absent → no Feedback Loop Context heading", () => {
    const prompt = composeStageUserPrompt(baseInput(), "emit_stage_envelope");
    expect(prompt).not.toContain("Feedback Loop Context");
  });

  it("source on replay gets both emit policy hints and Feedback Loop Context", () => {
    const prompt = composeStageUserPrompt(
      {
        ...baseInput(),
        feedbackLoopEmitContext: feedbackLoopPolicy,
        feedbackLoopContext: makeFeedbackLoopContext(),
      },
      "emit_stage_envelope",
    );
    expect(prompt).toContain("feedback_loop is required");
    expect(prompt).toContain("Allowed send_back target: plan");
    expect(prompt).toContain("Feedback Loop Context");
    expect(prompt).toContain("Please tighten the acceptance criteria");
  });
});

describe("composeStageUserPrompt tool output guidance", () => {
  it("stages with MCP learn that large results are saved as artifacts", () => {
    const prompt = composeStageUserPrompt(
      { ...baseInput(), resolvedMcpServers: { exa: { url: "https://mcp.example.invalid" } } },
      "emit_stage_envelope",
      undefined,
      "write_stage_artifact",
    );
    expect(prompt).toContain(
      "Large tool results are saved automatically as stage artifacts under stages/oss-plan-investigation/attempts/1/artifacts/tool-output/.",
    );
    expect(prompt).toContain("do not copy tool output into write_stage_artifact.");
  });

  it("stages without MCP or email get no tool output guidance", () => {
    const prompt = composeStageUserPrompt(
      baseInput(),
      "emit_stage_envelope",
      undefined,
      "write_stage_artifact",
    );
    expect(prompt).not.toContain("Large tool results");
  });
});

describe("composeStageUserPrompt sandbox artifact guidance", () => {
  it("sandboxed prompt names durable write_stage_artifact and /workspace/grants", () => {
    const prompt = composeStageUserPrompt(
      {
        ...baseInput(),
        roots: {
          ...buildStageRoots("/tmp/run-ws", "oss-plan-investigation"),
          containerName: "stageflow-run-oss-plan-investigation-1-abc",
        },
      },
      "emit_stage_envelope",
      undefined,
      "write_stage_artifact",
    );
    expect(prompt).toContain("Durable stage artifacts only via write_stage_artifact");
    expect(prompt).toContain("No prior artifacts are granted in this sandbox.");
  });

  it("lists each granted file at its sandbox path", () => {
    const prompt = composeStageUserPrompt(
      {
        ...baseInput(),
        roots: {
          ...buildStageRoots("/tmp/run-ws", "post-review"),
          containerName: "stageflow-run-post-review-1-abc",
          artifactGrants: [
            {
              listedPath: "stages/review-pr/attempts/1/artifacts/verified-findings.json",
              hostPath: "/tmp/verified-findings.json",
              containerPath: "/workspace/grants/review-pr/verified-findings.json",
              kind: "file",
            },
          ],
        },
      },
      "emit_stage_envelope",
      undefined,
      "write_stage_artifact",
    );
    expect(prompt).toContain(
      "- verified-findings.json (file) → /workspace/grants/review-pr/verified-findings.json",
    );
    expect(prompt).toContain(
      "from stages/review-pr/attempts/1/artifacts/verified-findings.json",
    );
    expect(prompt).toContain("A file grant is a file at that path.");
    expect(prompt).toContain("Scratch space is /workspace/work");
    expect(prompt).toContain("Desk /workspace/artifacts is not durable");
    expect(prompt).toContain("Do not open stages/<id>/attempts/...");
    expect(prompt).not.toContain("Attempt artifacts are at /workspace/artifacts");
  });

  it("non-sandbox guidance names the artifact tools without claiming grants", () => {
    const prompt = composeStageUserPrompt(
      baseInput(),
      "emit_stage_envelope",
      undefined,
      "write_stage_artifact",
    );
    expect(prompt).toContain("Change artifacts only with the artifact tools: write_stage_artifact");
    expect(prompt).not.toContain("/workspace/grants");
    expect(prompt).not.toContain("Desk /workspace/artifacts is not durable");
  });
});

describe("composeFeedbackResumePrompt", () => {
  it("includes labelled Feedback Loop Context for feedback_resume", () => {
    const ctx = makeFeedbackLoopContext();
    const prompt = composeFeedbackResumePrompt({
      ...baseInput(),
      sessionMode: "feedback_resume",
      feedbackLoopContext: ctx,
    });
    expect(prompt).toContain("Continue this stage after feedback-loop send-back");
    expect(prompt).toContain("Feedback Loop Context");
    expect(prompt).toContain("Session mode: feedback_resume (continuing the prior agent session)");
    expect(prompt).toContain("loop-1");
    expect(prompt).toContain("Please tighten the acceptance criteria");
  });

  it("fails closed when feedbackLoopContext is missing", () => {
    expect(() => composeFeedbackResumePrompt(baseInput())).toThrow(
      /feedback_resume requires feedbackLoopContext/,
    );
  });
});

const AUTHOR_PROMPT = "Fail closed if the source file is missing.";
const MISSING_FILE_STOP =
  "If a file you were given is not in that folder, stop and say so. Do not create stand-in documents.";
const CHANGE_APPROACH =
  "A rejected emit, a failed command, or a missing file ends that approach. Try another approach with the tools and inputs already given. Emit failure only when the stage can name a blocker none of those can get past. Do not create a stand-in for an input that could not be read.";

function hostInput(independence?: "strict" | "persistent" | "open", sandboxed = false) {
  const base = baseInput();
  return {
    ...base,
    stage: {
      ...base.stage,
      system_prompt: AUTHOR_PROMPT,
      ...(independence !== undefined ? { independence } : {}),
    },
    roots: sandboxed
      ? {
          ...buildStageRoots("/tmp/run-ws", "oss-plan-investigation"),
          containerName: "stageflow-run-oss-plan-investigation-1-abc",
          readonlyDir: "/sandbox/inputs",
        }
      : base.roots,
  };
}

describe("open change of approach", () => {
  it("puts the change-approach instruction in Claude's user prompt and Pi's stage assignment", () => {
    const input = hostInput("open", true);
    const user = composeStageUserPrompt(input, "emit_stage_envelope", undefined, "write_stage_artifact");
    const system = composeStagePiSystemPrompt(input, "emit_stage_envelope", undefined, "write_stage_artifact");

    expect(user).toContain(CHANGE_APPROACH);
    expect(user).not.toContain(MISSING_FILE_STOP);
    expect(user).toContain("One folder is mounted read-only at /sandbox/inputs. Read the files there.");
    expect(system.startsWith(AUTHOR_PROMPT)).toBe(true);
    expect(system.slice(0, AUTHOR_PROMPT.length)).toBe(AUTHOR_PROMPT);
    const assignment = system.indexOf("# Stage assignment");
    expect(assignment).toBeGreaterThan(AUTHOR_PROMPT.length);
    expect(system.slice(0, assignment)).not.toContain("ends that approach");
    expect(system.slice(assignment)).toContain(CHANGE_APPROACH);
    expect(system.slice(assignment)).not.toContain(MISSING_FILE_STOP);
  });

  it("keeps the missing-file stop sentence for strict, persistent, and an omitted level", () => {
    for (const independence of ["strict", "persistent", undefined] as const) {
      const input = hostInput(independence, true);
      const user = composeStageUserPrompt(input, "emit_stage_envelope", undefined, "write_stage_artifact");
      const system = composeStagePiSystemPrompt(input, "emit_stage_envelope", undefined, "write_stage_artifact");
      expect(user).toContain(MISSING_FILE_STOP);
      expect(user).not.toContain("ends that approach");
      expect(system.startsWith(AUTHOR_PROMPT)).toBe(true);
      expect(system).toContain(MISSING_FILE_STOP);
      expect(system).not.toContain("ends that approach");
    }
  });

  it("tells an open stage to change approach even when no read-only folder is mounted", () => {
    const input = hostInput("open");
    const user = composeStageUserPrompt(input, "emit_stage_envelope");
    const system = composeStagePiSystemPrompt(input, "emit_stage_envelope");
    expect(user).toContain(CHANGE_APPROACH);
    expect(user).not.toContain(MISSING_FILE_STOP);
    expect(system.startsWith(AUTHOR_PROMPT)).toBe(true);
    expect(system).toContain(CHANGE_APPROACH);
    expect(system).not.toContain(MISSING_FILE_STOP);
  });

  it("leaves strict and persistent host text without the change-approach instruction when no folder is mounted", () => {
    for (const independence of ["strict", "persistent", undefined] as const) {
      const user = composeStageUserPrompt(hostInput(independence), "emit_stage_envelope");
      expect(user).not.toContain("ends that approach");
      expect(user).not.toContain(MISSING_FILE_STOP);
    }
  });
});

describe("Pi stage system prompt", () => {
  it("carries the assignment and envelope contract, not the kickoff message", () => {
    const input = {
      ...baseInput(),
      stage: {
        ...baseInput().stage,
        system_prompt: "You are the planner.",
        payload_schema: { type: "object", properties: { plan: { type: "string" } } },
      },
    } as ReturnType<typeof baseInput>;
    const system = composeStagePiSystemPrompt(input, "emit_stage_envelope", undefined, "write_stage_artifact");
    expect(system.startsWith("You are the planner.")).toBe(true);
    expect(system).toContain("# Working state");
    expect(system).toContain("working_state");
    expect(system).toContain(`Goal: ${input.task.goal}`);
    expect(system).toContain("Required final action: call emit_stage_envelope");
    expect(system).toContain('"plan"');
    const kickoff = composeStagePiKickoffPrompt(input);
    expect(kickoff).not.toContain(input.task.goal);
    expect(kickoff).not.toContain("emit_stage_envelope");
    expect(kickoff).toContain("Stage assignment");
  });
});
