import type { WorkshopPinCoordinator } from "../workshop/workshopPin.js";
import {
  createOperatorAgentHost,
  invokeProfileTool,
  type OperatorAgentModel,
} from "./host.js";
import type { DocsRetriever } from "./docsRetrieval.js";
import { createAgentAuthorProfile } from "./profiles/agentAuthor.js";
import { createStageflowGuideProfile } from "./profiles/stageflowGuide.js";
import {
  createWorkshopAuthorProfile,
  isTaskProposalIntent,
  proposeStageFromUserMessage,
  proposeTaskFromUserMessage,
  WORKSHOP_AUTHOR_PROFILE_ID,
  type WorkshopAuthorProfileOptions,
} from "./profiles/workshopAuthor.js";
import type {
  OperatorAgentHost,
  OperatorAgentProposal,
  OperatorAgentSessionEvent,
} from "./types.js";

export type FakeOperatorTurn =
  | { type: "echo" }
  | { type: "propose_stage" }
  | { type: "propose_task" }
  | {
      type: "events";
      events: OperatorAgentSessionEvent[];
    }
  | {
      type: "propose";
      proposal: OperatorAgentProposal;
      message?: string;
    }
  | {
      type: "call_tool";
      name: string;
      args?: Record<string, unknown>;
      message?: string;
    };

/**
 * Deterministic Operator Agent Host for Workshop and tests.
 * Does not call a live provider — scripted turns or auto stage/task mutations.
 */
export function createFakeOperatorAgentModel(
  script: FakeOperatorTurn[] = [{ type: "propose_stage" }],
): OperatorAgentModel {
  let index = 0;
  return {
    async complete({ profile, message, tools, onActivity }) {
      const turn = script[Math.min(index, script.length - 1)] ?? {
        type: "propose_stage" as const,
      };
      index += 1;

      if (turn.type === "events") {
        return { events: turn.events };
      }

      if (turn.type === "echo") {
        return {
          events: [
            {
              type: "message",
              role: "assistant",
              text: `Got it: ${message}`,
            },
          ],
        };
      }

      if (turn.type === "call_tool") {
        const args = turn.args ?? {};
        const callId = `${turn.name}-${index}`;
        onActivity?.({ id: callId, name: turn.name, status: "running", args });
        const result = await invokeProfileTool(
          profile,
          turn.name,
          args,
          tools,
        );
        onActivity?.(
          result.ok
            ? { id: callId, name: turn.name, status: "complete", result: result.content }
            : { id: callId, name: turn.name, status: "error", errorMessage: result.error ?? "unknown error" },
        );
        const events: OperatorAgentSessionEvent[] = [
          { type: "tool_result", name: turn.name, result },
        ];
        if (turn.message) {
          events.push({
            type: "message",
            role: "assistant",
            text: turn.message,
          });
        } else if (!result.ok) {
          events.push({
            type: "message",
            role: "assistant",
            text: `Retrieval unavailable (${result.error ?? "error"}). Continuing with the baked Workshop Author playbook.`,
          });
        }
        return { events };
      }

      if (turn.type === "propose") {
        tools.emitProposal(turn.proposal);
        return {
          events: [
            {
              type: "message",
              role: "assistant",
              text:
                turn.message ??
                `Applied to draft: ${turn.proposal.summary}. Accept confirms; Reject undoes when the draft is unchanged.`,
            },
            { type: "proposal", proposal: turn.proposal },
          ],
        };
      }

      const proposal =
        turn.type === "propose_task" || isTaskProposalIntent(message)
          ? proposeTaskFromUserMessage(tools, message)
          : proposeStageFromUserMessage(tools, message);
      return {
        events: [
          {
            type: "message",
            role: "assistant",
            text: `Applied to draft: ${proposal.summary}. Accept confirms; Reject undoes when the draft is unchanged. Nothing was written to disk — Save when you are ready.`,
          },
          { type: "proposal", proposal },
        ],
      };
    },
  };
}

export type WorkshopOperatorHostOptions = WorkshopAuthorProfileOptions & {
  script?: FakeOperatorTurn[];
  retriever?: DocsRetriever;
  /**
   * Inject a model (e.g. live Pi). When omitted, uses the fake scripted model
   * — keep as the test / default path (R13).
   */
  model?: OperatorAgentModel;
  workshopPin?: WorkshopPinCoordinator;
};

export function createWorkshopOperatorHost(
  scriptOrOptions?: FakeOperatorTurn[] | WorkshopOperatorHostOptions,
): OperatorAgentHost {
  const options: WorkshopOperatorHostOptions = Array.isArray(scriptOrOptions)
    ? { script: scriptOrOptions }
    : (scriptOrOptions ?? {});
  const host = createOperatorAgentHost(
    options.model ?? createFakeOperatorAgentModel(options.script),
    [
      createWorkshopAuthorProfile({
        retriever: options.retriever,
        projectRoot: options.projectRoot,
      }),
      createAgentAuthorProfile(),
      createStageflowGuideProfile(),
    ],
    { ...(options.workshopPin ? { workshopPin: options.workshopPin } : {}) },
  );
  return host;
}

export { WORKSHOP_AUTHOR_PROFILE_ID };
