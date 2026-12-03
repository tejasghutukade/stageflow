/**
 * Parse IR `pre_emit_checks` (emit-phase). Target `verify` emit items are mapped
 * in yamlDialect.ts then parsed here. Legacy YAML still authors this key.
 */
import { Effect, Result } from "effect";
import { parseFunctionGrants } from "./loadFunction.js";
import { STAGE_GATE_KINDS, type StageGateKind } from "../types/stage.js";
import type { PreEmitCheck } from "../types/preEmitCheck.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGateKind(value: unknown): value is StageGateKind {
  return typeof value === "string" && (STAGE_GATE_KINDS as readonly string[]).includes(value);
}

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function failureIssues(label: string, message: string): readonly LoadIssue[] {
  return [
    {
      code: "stage.invalid_pre_emit_checks",
      message: `Invalid stage ${label}: pre_emit_checks ${message}`,
      category: "stage",
    },
  ];
}

function parsePreEmitCheckEffect(
  raw: unknown,
  label: string,
  index: number,
): Effect.Effect<PreEmitCheck, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (!isPlainObject(raw)) {
      return yield* Effect.fail(failureIssues(label, `[${index}] must be an object`));
    }
    if (typeof raw.id !== "string" || raw.id.trim() === "") {
      return yield* Effect.fail(failureIssues(label, `[${index}].id must be a non-empty string`));
    }
    if (typeof raw.type !== "string") {
      return yield* Effect.fail(failureIssues(label, `[${index}].type must be a string`));
    }
    const id = raw.id.trim();

    if (raw.type === "gate") {
      if (!isGateKind(raw.kind)) {
        return yield* Effect.fail(
          failureIssues(label, `[${index}].kind must be one of ${STAGE_GATE_KINDS.join(", ")}`),
        );
      }
      return { id, type: "gate", kind: raw.kind };
    }

    if (raw.type === "function") {
      const grants = parseFunctionGrants(raw.grants, `[${index}].grants`);
      if (!grants.ok) return yield* Effect.fail(failureIssues(label, grants.message));
      if (typeof raw.function !== "string" || raw.function.trim() === "") {
        return yield* Effect.fail(failureIssues(label, `[${index}] function check requires a function id`));
      }
      return { id, type: "function", function: raw.function.trim(), grants: grants.value };
    }

    if (raw.type === "artifact_declared") {
      if (typeof raw.basename !== "string" || raw.basename.trim() === "") {
        return yield* Effect.fail(failureIssues(label, `[${index}].basename must be a non-empty string`));
      }
      return {
        id,
        type: "artifact_declared",
        basename: raw.basename.trim(),
      };
    }

    return yield* Effect.fail(failureIssues(label, `[${index}].type "${raw.type}" is unsupported`));
  });
}

function parsePreEmitChecksEffect(
  raw: unknown,
  label: string,
): Effect.Effect<PreEmitCheck[] | undefined, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length === 0) {
      return yield* Effect.fail(failureIssues(label, "must be a non-empty array"));
    }

    const checks: PreEmitCheck[] = [];
    for (let index = 0; index < raw.length; index++) {
      checks.push(yield* parsePreEmitCheckEffect(raw[index], label, index));
    }

    const duplicate = checks.find(
      (check, index) => checks.findIndex((item) => item.id === check.id) !== index,
    );
    if (duplicate) {
      return yield* Effect.fail(failureIssues(label, `id "${duplicate.id}" is duplicated`));
    }

    return checks;
  });
}

export function parsePreEmitChecks(
  raw: unknown,
  label: string,
): LoadOutcome<PreEmitCheck[] | undefined> {
  return toLoadOutcome(parsePreEmitChecksEffect(raw, label));
}