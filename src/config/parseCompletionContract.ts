/**
 * Parse IR `completion` / `recovery` objects (DAG wiring after compile, or
 * legacy YAML keys). Target YAML `on_verify_fail` / after-phase `verify` are
 * compiled onto these shapes in yamlDialect.ts before this parser runs.
 */
import path from "node:path";
import { Effect, Result } from "effect";
import type {
  CompletionCheck,
  CompletionContract,
  RecoveryPolicy,
} from "../types/completion.js";
import { STAGE_GATE_KINDS, type StageGateKind } from "../types/stage.js";
import { parseFunctionGrants } from "./loadFunction.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";

type ExecutionPolicy = {
  completion?: CompletionContract;
  recovery?: RecoveryPolicy;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function failureIssues(
  stageId: string,
  field: "completion" | "recovery",
  message: string,
): readonly LoadIssue[] {
  return [
    {
      code:
        field === "completion"
          ? "pipeline.invalid_completion"
          : "pipeline.invalid_recovery",
      message: `Stage "${stageId}" ${field}: ${message}`,
      category: "pipeline",
    },
  ];
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): string | undefined {
  return Object.keys(value).find((key) => !allowed.includes(key));
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function recoveryRequiresCompletionIssue(stageId: string): LoadIssue {
  return {
    code: "pipeline.invalid_recovery",
    message: `Stage "${stageId}" recovery: requires a completion contract`,
    category: "pipeline",
  };
}

function isGateKind(value: unknown): value is StageGateKind {
  return typeof value === "string" && (STAGE_GATE_KINDS as readonly string[]).includes(value);
}

function parsePathFields(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => typeof item === "string" && item.trim() !== "")
  ) {
    return undefined;
  }
  const fields = value.map((item) => item.trim());
  return new Set(fields).size === fields.length ? fields : undefined;
}

function parseCheckEffect(
  raw: unknown,
  stageId: string,
  index: number,
): Effect.Effect<CompletionCheck, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (!isPlainObject(raw)) {
      return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}] must be an object`));
    }
    if (typeof raw.id !== "string" || raw.id.trim() === "") {
      return yield* Effect.fail(
        failureIssues(stageId, "completion", `checks[${index}].id must be a non-empty string`),
      );
    }
    if (typeof raw.type !== "string") {
      return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}].type must be a string`));
    }
    const id = raw.id.trim();

    if (raw.type === "command") {
      const unknown = hasOnlyKeys(raw, ["id", "type", "run", "cwd", "timeout_ms"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      if (typeof raw.run !== "string" || raw.run.trim() === "") {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}] command check requires a non-empty run`),
        );
      }
      if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || raw.cwd.trim() === "")) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}].cwd must be a non-empty string`));
      }
      if (raw.timeout_ms !== undefined && !isPositiveInteger(raw.timeout_ms)) {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}].timeout_ms must be a positive integer`),
        );
      }
      return {
        id,
        type: "command",
        run: raw.run.trim(),
        ...(typeof raw.cwd === "string" ? { cwd: raw.cwd.trim() } : {}),
        ...(typeof raw.timeout_ms === "number" ? { timeout_ms: raw.timeout_ms } : {}),
      };
    }

    if (raw.type === "artifact") {
      const unknown = hasOnlyKeys(raw, ["id", "type", "path", "nonempty"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      if (typeof raw.path !== "string" || raw.path.trim() === "") {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}] artifact check requires a non-empty path`),
        );
      }
      const artifactPath = raw.path.trim();
      const normalizedPath = path.normalize(artifactPath);
      if (
        path.isAbsolute(artifactPath) ||
        normalizedPath === ".." ||
        normalizedPath.startsWith(`..${path.sep}`)
      ) {
        return yield* Effect.fail(
          failureIssues(
            stageId,
            "completion",
            `checks[${index}] artifact path must stay inside the attempt artifact directory`,
          ),
        );
      }
      if (raw.nonempty !== undefined && typeof raw.nonempty !== "boolean") {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}].nonempty must be a boolean`));
      }
      return {
        id,
        type: "artifact",
        path: artifactPath,
        ...(typeof raw.nonempty === "boolean" ? { nonempty: raw.nonempty } : {}),
      };
    }

    if (raw.type === "checklist") {
      const unknown = hasOnlyKeys(raw, ["id", "type", "items"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      if (
        !Array.isArray(raw.items) ||
        raw.items.length === 0 ||
        !raw.items.every((item) => typeof item === "string" && item.trim() !== "")
      ) {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}] checklist requires a non-empty items array of strings`),
        );
      }
      const items = raw.items.map((item) => item.trim());
      if (new Set(items).size !== items.length) {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}] checklist items must be unique`),
        );
      }
      return { id, type: "checklist", items };
    }

    if (raw.type === "payload_schema") {
      const unknown = hasOnlyKeys(raw, ["id", "type"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      return { id, type: "payload_schema" };
    }

    if (raw.type === "browser_login") {
      const unknown = hasOnlyKeys(raw, ["id", "type"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      return { id, type: "browser_login" };
    }

    if (raw.type === "gate") {
      const unknown = hasOnlyKeys(raw, ["id", "type", "kind"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      if (!isGateKind(raw.kind)) {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}].kind must be one of ${STAGE_GATE_KINDS.join(", ")}`),
        );
      }
      return { id, type: "gate", kind: raw.kind };
    }

    if (raw.type === "function") {
      const unknown = hasOnlyKeys(raw, ["id", "type", "function", "grants"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      if (typeof raw.function !== "string" || raw.function.trim() === "") {
        return yield* Effect.fail(
          failureIssues(stageId, "completion", `checks[${index}] function check requires a function id`),
        );
      }
      const grants = parseFunctionGrants(raw.grants, `checks[${index}].grants`);
      if (!grants.ok) return yield* Effect.fail(failureIssues(stageId, "completion", grants.message));
      return { id, type: "function", function: raw.function.trim(), grants: grants.value };
    }

    if (raw.type === "checkout_changes") {
      const unknown = hasOnlyKeys(raw, ["id", "type", "path_fields"]);
      if (unknown) {
        return yield* Effect.fail(failureIssues(stageId, "completion", `checks[${index}]: unknown key "${unknown}"`));
      }
      const pathFields = parsePathFields(raw.path_fields);
      if (raw.path_fields !== undefined && pathFields === undefined) {
        return yield* Effect.fail(
          failureIssues(
            stageId,
            "completion",
            `checks[${index}].path_fields must be a unique, non-empty array of strings`,
          ),
        );
      }
      return {
        id,
        type: "checkout_changes",
        ...(pathFields !== undefined ? { path_fields: pathFields } : {}),
      };
    }

    return yield* Effect.fail(
      failureIssues(stageId, "completion", `checks[${index}].type "${raw.type}" is unsupported`),
    );
  });
}

function parseCompletionEffect(
  raw: unknown,
  stageId: string,
): Effect.Effect<CompletionContract | undefined, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (raw === undefined) return undefined;
    if (!isPlainObject(raw)) return yield* Effect.fail(failureIssues(stageId, "completion", "must be an object"));
    const unknown = hasOnlyKeys(raw, ["mode", "checks"]);
    if (unknown) return yield* Effect.fail(failureIssues(stageId, "completion", `unknown key "${unknown}"`));
    if (raw.mode !== undefined && raw.mode !== "all") {
      return yield* Effect.fail(failureIssues(stageId, "completion", 'mode must be "all"'));
    }
    if (!Array.isArray(raw.checks) || raw.checks.length === 0) {
      return yield* Effect.fail(failureIssues(stageId, "completion", "checks must be a non-empty array"));
    }
    const checks: CompletionCheck[] = [];
    for (let index = 0; index < raw.checks.length; index++) {
      checks.push(yield* parseCheckEffect(raw.checks[index], stageId, index));
    }
    const duplicates = checks.find((check, index) => checks.findIndex((item) => item.id === check.id) !== index);
    if (duplicates) {
      return yield* Effect.fail(failureIssues(stageId, "completion", `check id "${duplicates.id}" is duplicated`));
    }
    return { mode: "all", checks };
  });
}

function parseRecoveryEffect(
  raw: unknown,
  stageId: string,
  hasCompletion: boolean,
): Effect.Effect<RecoveryPolicy | undefined, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (raw === undefined) return undefined;
    if (!hasCompletion) return yield* Effect.fail([recoveryRequiresCompletionIssue(stageId)]);
    if (!isPlainObject(raw)) return yield* Effect.fail(failureIssues(stageId, "recovery", "must be an object"));
    const unknown = hasOnlyKeys(raw, ["mode", "max_attempts", "retry_safety", "include_failed_checks"]);
    if (unknown) return yield* Effect.fail(failureIssues(stageId, "recovery", `unknown key "${unknown}"`));
    if (raw.mode !== "repair" && raw.mode !== "manual") {
      return yield* Effect.fail(failureIssues(stageId, "recovery", 'mode must be "repair" or "manual"'));
    }
    if (raw.retry_safety !== "idempotent" && raw.retry_safety !== "side_effecting") {
      return yield* Effect.fail(failureIssues(stageId, "recovery", 'retry_safety must be "idempotent" or "side_effecting"'));
    }
    if (raw.include_failed_checks !== undefined && typeof raw.include_failed_checks !== "boolean") {
      return yield* Effect.fail(failureIssues(stageId, "recovery", "include_failed_checks must be a boolean"));
    }
    if (raw.mode === "repair") {
      if (!isPositiveInteger(raw.max_attempts)) {
        return yield* Effect.fail(failureIssues(stageId, "recovery", "repair requires max_attempts to be a positive integer"));
      }
      if (raw.retry_safety !== "idempotent") {
        return yield* Effect.fail(failureIssues(stageId, "recovery", "automatic repair requires retry_safety: idempotent"));
      }
      return {
        mode: "repair",
        max_attempts: raw.max_attempts,
        retry_safety: "idempotent",
        include_failed_checks: raw.include_failed_checks ?? true,
      };
    }
    return {
      mode: "manual",
      retry_safety: raw.retry_safety,
      ...(typeof raw.include_failed_checks === "boolean"
        ? { include_failed_checks: raw.include_failed_checks }
        : {}),
    };
  });
}

function parseExecutionPolicyEffect(
  raw: Record<string, unknown>,
  stageId: string,
  options?: { requireCompletionForRecovery?: boolean },
): Effect.Effect<ExecutionPolicy, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const completion = yield* parseCompletionEffect(raw.completion, stageId);
    const requireCompletion = options?.requireCompletionForRecovery ?? true;
    const recovery = yield* parseRecoveryEffect(
      raw.recovery,
      stageId,
      requireCompletion ? completion !== undefined : true,
    );
    return {
      ...(completion !== undefined ? { completion } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}

export function parseExecutionPolicy(
  raw: Record<string, unknown>,
  stageId: string,
  options?: { requireCompletionForRecovery?: boolean },
): LoadOutcome<ExecutionPolicy> {
  return toLoadOutcome(parseExecutionPolicyEffect(raw, stageId, options));
}