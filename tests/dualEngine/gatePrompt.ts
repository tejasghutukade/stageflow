import type { AskOperatorAnswer, AskOperatorPrompt } from "../../src/tools/askOperator.js";
import type { StageGateKind } from "../../src/types/stage.js";

export type ScriptedGate = { gateId: string; kind: StageGateKind };

const gateScripts: Record<
  StageGateKind,
  {
    prompt: (id: string) => AskOperatorPrompt;
    answer: (id: string, decision: "accept" | "reject") => AskOperatorAnswer;
  }
> = {
  free_text: {
    prompt: (id) => ({ kind: "free_text", id, message: id }),
    answer: (id) => ({ promptId: id, kind: "free_text", text: "answered" }),
  },
  confirm: {
    prompt: (id) => ({ kind: "confirm", id, message: id }),
    answer: (id, decision) => ({ promptId: id, kind: "confirm", decision }),
  },
  artifact_backed: {
    prompt: (id) => ({ kind: "artifact_backed", id, message: id, artifacts: [`${id}.md`] }),
    answer: (id, decision) => ({ promptId: id, kind: "artifact_backed", decision }),
  },
  multi_question: {
    prompt: (id) => ({
      kind: "multi_question",
      id,
      questions: [{ kind: "free_text", id: `${id}-q`, message: id }],
    }),
    answer: (id) => ({
      promptId: id,
      kind: "multi_question",
      answers: { [`${id}-q`]: { kind: "free_text", text: "answered" } },
    }),
  },
};

/** The prompt both engines open for a scripted gate. Ids stay stable so answers match. */
export function promptForGate(gate: ScriptedGate): AskOperatorPrompt {
  return gateScripts[gate.kind].prompt(gate.gateId);
}

export function answerForGate(
  gate: ScriptedGate,
  decision: "accept" | "reject" = "accept",
): AskOperatorAnswer {
  return gateScripts[gate.kind].answer(gate.gateId, decision);
}
