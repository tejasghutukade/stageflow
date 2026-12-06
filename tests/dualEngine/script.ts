import type { StageEnvelope } from "../../src/types/envelope.js";
import { okEnvelope } from "../helpers/envelopes.js";

/** `delayMs` is how long the attempt takes to settle on both engines; it makes completion order explicit. */
export type ScriptedAttempt =
  | { status: "succeeded"; envelope: StageEnvelope; delayMs?: number }
  | { status: "failed"; reason: string; delayMs?: number };

/** Keyed by stage instance id; one entry per attempt (attempt 1 first). A missing entry means "succeed with okEnvelope(id)". */
export type DualEngineScript = Record<string, ScriptedAttempt[]>;

export function scriptedAttempt(script: DualEngineScript, stageId: string, attempt: number): ScriptedAttempt {
  return script[stageId]?.[attempt - 1] ?? { status: "succeeded", envelope: okEnvelope(stageId) };
}
