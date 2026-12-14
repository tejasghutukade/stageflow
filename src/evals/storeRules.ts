import { randomBytes } from "node:crypto";
import { EVAL_LIMITS, EVAL_RUN_ID_PREFIX } from "./constants.js";
import { EvalStoreError } from "./storeError.js";

/** Rules every `EvalStorePort` implementation applies the same way. */

export function newEvalRunId(): string {
  return `${EVAL_RUN_ID_PREFIX}${randomBytes(6).toString("hex")}`;
}

export function evalRunNotFound(evalRunId: string): EvalStoreError {
  return new EvalStoreError("EVAL_RUN_NOT_FOUND", `Eval run not found: ${evalRunId}`);
}

/** Trims, checks length and drops case-insensitive repeats, keeping the first spelling. */
export function normalizeEvalTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const name = raw.trim();
    if (name.length < 1 || name.length > EVAL_LIMITS.failureTypeNameMaxChars) {
      throw new Error(`Failure type must be 1-${EVAL_LIMITS.failureTypeNameMaxChars} characters`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

export function assertNoteLength(kind: "Review" | "Label", note: string | null | undefined): void {
  if (typeof note === "string" && note.length > EVAL_LIMITS.reviewNoteMaxChars) {
    throw new Error(`${kind} note must be at most ${EVAL_LIMITS.reviewNoteMaxChars} characters`);
  }
}

export function encodeEvalRunCursor(createdAt: string, evalRunId: string): string {
  return Buffer.from(JSON.stringify([createdAt, evalRunId]), "utf8").toString("base64url");
}

export function decodeEvalRunCursor(cursor: string): [createdAt: string, evalRunId: string] {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string];
}
