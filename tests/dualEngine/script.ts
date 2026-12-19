import type { StageEnvelope } from "../../src/types/envelope.js";
import { okEnvelope } from "../helpers/envelopes.js";
import type { ScriptedGate } from "./gatePrompt.js";

/** `delayMs` is how long the attempt takes to settle on both engines; it makes completion order explicit. */
export type ScriptedAttempt =
  | { status: "succeeded"; envelope: StageEnvelope; delayMs?: number }
  | {
      status: "failed";
      reason: string;
      code?: string;
      delayMs?: number;
      /** Same-attempt resume. A retry uses the next array entry instead. */
      onResume?: ScriptedAttempt;
    }
  | {
      status: "verify_failed";
      envelope: StageEnvelope;
      reason: string;
      failedChecks?: unknown;
      delayMs?: number;
    }
  /** Stays running until the stage is abandoned. */
  | { status: "hold"; delayMs?: number }
  /**
   * The Host stops while the attempt is in a model turn (a `restart` step). `then` is what the
   * same attempt does once a new Host picks it up.
   */
  | { status: "interrupted"; then: ScriptedAttempt; delayMs?: number }
  | {
      status: "waiting";
      gates: ScriptedGate[];
      answers: unknown[];
      /** What the attempt does after every gate in this round is answered. */
      then: ScriptedAttempt;
      delayMs?: number;
    };

export type ScenarioStep =
  | { op: "retry"; stageId: string }
  | { op: "resume"; stageId: string }
  | { op: "abandon"; stageId: string }
  | { op: "recover"; stageId: string; action: "retry" | "stop"; guidance?: string }
  /** The Host stops while the stage's `interrupted` attempt is in its model turn, and a new Host starts on the same stores. */
  | { op: "restart"; stageId: string }
  /** The operator's decision for a loop parked by `wait_for_human`. */
  | { op: "feedback-decide"; stageId: string; decision: "extend" | "continue" | "abandon"; reason?: string };

/** Keyed by stage instance id; one entry per attempt (attempt 1 first). A missing entry means "succeed with okEnvelope(id)". */
export type DualEngineScript = Record<string, ScriptedAttempt[]>;

export function scriptedAttempt(script: DualEngineScript, stageId: string, attempt: number): ScriptedAttempt {
  return script[stageId]?.[attempt - 1] ?? { status: "succeeded", envelope: okEnvelope(stageId) };
}

export function scriptHasWait(script: DualEngineScript): boolean {
  return Object.values(script).some((attempts) => attempts.some((attempt) => hasStatus(attempt, "waiting")));
}

export function scriptHasHold(script: DualEngineScript): boolean {
  return Object.values(script).some((attempts) => attempts.some((attempt) => attempt.status === "hold"));
}

function hasStatus(attempt: ScriptedAttempt, status: ScriptedAttempt["status"]): boolean {
  if (attempt.status === status) return true;
  if (attempt.status === "waiting" || attempt.status === "interrupted") return hasStatus(attempt.then, status);
  if (attempt.status === "failed" && attempt.onResume !== undefined) return hasStatus(attempt.onResume, status);
  return false;
}

/**
 * What a stage's routing function answers, one entry per call (the first call first).
 * A stage without an entry selects every eligible child. `answer` is the raw value the
 * function returns; both engines judge it with `judgeFunctionRoute`.
 */
export type ScriptedRoute =
  | { status: "selected"; nextStageIds: string[] }
  | { status: "error"; code?: string; message?: string }
  | { status: "answer"; value: unknown };

export type ScriptedRoutes = Record<string, ScriptedRoute[]>;
