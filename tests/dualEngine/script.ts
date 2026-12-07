import type { StageEnvelope } from "../../src/types/envelope.js";
import { okEnvelope } from "../helpers/envelopes.js";
import type { ScriptedGate } from "./gatePrompt.js";

/** `delayMs` is how long the attempt takes to settle on both engines; it makes completion order explicit. */
export type ScriptedAttempt =
  | { status: "succeeded"; envelope: StageEnvelope; delayMs?: number }
  | { status: "failed"; reason: string; delayMs?: number }
  | {
      status: "waiting";
      gates: ScriptedGate[];
      answers: unknown[];
      /** What the attempt does after every gate in this round is answered. */
      then: ScriptedAttempt;
      delayMs?: number;
    };

/** Keyed by stage instance id; one entry per attempt (attempt 1 first). A missing entry means "succeed with okEnvelope(id)". */
export type DualEngineScript = Record<string, ScriptedAttempt[]>;

export function scriptedAttempt(script: DualEngineScript, stageId: string, attempt: number): ScriptedAttempt {
  return script[stageId]?.[attempt - 1] ?? { status: "succeeded", envelope: okEnvelope(stageId) };
}

export function scriptHasWait(script: DualEngineScript): boolean {
  return Object.values(script).some((attempts) => attempts.some((attempt) => attempt.status === "waiting"));
}
