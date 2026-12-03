import { Effect, Result } from "effect";
import { parse as parseYaml } from "yaml";
import type { CheckoutDescriptor, TaskFile, TaskGitIdentity } from "../types/task.js";
import { resolveWorkspaceBinding } from "../runtime/workspaceBinding.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";
import { yamlParsePosition } from "./yamlParsePosition.js";
import {
  catalogReadErrorMessage,
  type CatalogPath,
  type CatalogPathDisplay,
  type CatalogSource,
} from "./catalogSource.js";
import { folderLoadScope, sourceLoadScope, type CatalogLoadScope } from "./catalogLoadScope.js";
import { runEffect } from "../effect/runEffect.js";
import { CatalogSourceService, catalogSourceFromInstance } from "./catalogSourceEffect.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCheckout(value: unknown): CheckoutDescriptor | undefined {
  if (typeof value === "string") return value;
  if (isPlainObject(value)) {
    const branch = typeof value.branch === "string" ? value.branch : undefined;
    const base = typeof value.base === "string" ? value.base : undefined;
    return { ...(branch !== undefined ? { branch } : {}), ...(base !== undefined ? { base } : {}) };
  }
  return undefined;
}

function parseGitIdentity(raw: unknown): TaskGitIdentity | undefined {
  if (!isPlainObject(raw)) return undefined;
  const identity: TaskGitIdentity = {};
  if (typeof raw.name === "string") identity.name = raw.name;
  if (typeof raw.email === "string") identity.email = raw.email;
  return identity;
}

export function coerceTaskFile(raw: unknown): TaskFile | undefined {
  const record = raw as Record<string, unknown> | null | undefined;
  if (typeof record?.id !== "string" || typeof record?.goal !== "string") {
    return undefined;
  }
  if (record.input !== undefined && !isPlainObject(record.input)) {
    return undefined;
  }

  return {
    id: record.id,
    goal: record.goal,
    context: typeof record.context === "string" ? record.context : undefined,
    constraints: typeof record.constraints === "string" ? record.constraints : undefined,
    checkout: parseCheckout(record.checkout),
    ...(typeof record.repository === "string" ? { repository: record.repository } : {}),
    ...(typeof record.ref === "string" ? { ref: record.ref } : {}),
    ...(typeof record.run_branch_template === "string"
      ? { run_branch_template: record.run_branch_template }
      : {}),
    ...(isPlainObject(record.git_identity)
      ? { git_identity: parseGitIdentity(record.git_identity) }
      : {}),
    ...(record.input !== undefined ? { input: record.input } : {}),
  };
}

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function parseTaskFileEffect(raw: unknown, source = "task"): Effect.Effect<TaskFile, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const record = raw as Record<string, unknown> | null | undefined;
    const task = coerceTaskFile(raw);
    if (task === undefined) {
      if (typeof record?.id === "string" && typeof record?.goal === "string") {
        return yield* Effect.fail([
          {
            code: "task.invalid_shape",
            message: `Invalid ${source}: input must be an object`,
            category: "task",
            taskId: record.id,
          },
        ] satisfies readonly LoadIssue[]);
      }
      return yield* Effect.fail([
        {
          code: "task.invalid_shape",
          message: `Invalid ${source}: id and goal are required strings`,
          category: "task",
          taskId: typeof record?.id === "string" ? record.id : undefined,
        },
      ] satisfies readonly LoadIssue[]);
    }

    const binding = resolveWorkspaceBinding(task);
    if (!binding.ok) {
      return yield* Effect.fail(
        binding.issues.map((issue) => {
          if (issue.category !== "task") return issue;
          return { ...issue, taskId: task.id };
        }),
      );
    }

    if (isPlainObject(record?.checkout)) {
      const { branch, base } = record.checkout;
      if (branch !== undefined && typeof branch !== "string") {
        return yield* Effect.fail([
          {
            code: "task.invalid_shape",
            message: `Invalid ${source}: checkout.branch must be a string`,
            category: "task",
            taskId: task.id,
          },
        ] satisfies readonly LoadIssue[]);
      }
      if (base !== undefined && typeof base !== "string") {
        return yield* Effect.fail([
          {
            code: "task.invalid_shape",
            message: `Invalid ${source}: checkout.base must be a string`,
            category: "task",
            taskId: task.id,
          },
        ] satisfies readonly LoadIssue[]);
      }
    }

    return yield* Effect.succeed(task);
  });
}

export function parseTaskFile(raw: unknown, source = "task"): LoadOutcome<TaskFile> {
  return toLoadOutcome(parseTaskFileEffect(raw, source));
}

function loadTaskFromYamlOutcomeEffect(
  yamlText: string,
  source = "task yaml",
): Effect.Effect<TaskFile, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: () => parseYaml(yamlText),
      catch: (err): readonly LoadIssue[] => [
        {
          code: "task.load_error",
          message: err instanceof Error ? err.message : String(err),
          category: "task",
          ...yamlParsePosition(err),
        },
      ],
    });
    return yield* parseTaskFileEffect(raw, source);
  });
}

export function loadTaskFromYamlOutcome(
  yamlText: string,
  source = "task yaml",
): LoadOutcome<TaskFile> {
  return toLoadOutcome(loadTaskFromYamlOutcomeEffect(yamlText, source));
}

function loadTaskInScopeEffect(
  scope: CatalogLoadScope,
  taskPath: CatalogPath,
): Effect.Effect<LoadOutcome<TaskFile>, never, CatalogSourceService> {
  return Effect.gen(function* () {
    const filePath = scope.display.toDisplay(taskPath);
    const catalogSource = yield* CatalogSourceService;
    const readResult = yield* Effect.result(catalogSource.readText(taskPath));
    if (Result.isFailure(readResult)) {
      const message = catalogReadErrorMessage(readResult.failure, filePath);
      return loadFailure([
        {
          code: "task.load_error",
          message,
          category: "task",
        },
      ]);
    }
    return loadTaskFromYamlOutcome(readResult.success, `task file ${filePath}`);
  });
}

export async function loadTaskOutcome(filePath: string): Promise<LoadOutcome<TaskFile>> {
  const { scope, anchor } = folderLoadScope(filePath);
  return runEffect(
    loadTaskInScopeEffect(scope, anchor).pipe(Effect.provide(catalogSourceFromInstance(scope.source))),
  );
}

export async function loadTaskFromSourceOutcome(
  source: CatalogSource,
  taskPath: CatalogPath,
  options: { display?: CatalogPathDisplay } = {},
): Promise<LoadOutcome<TaskFile>> {
  const scope = sourceLoadScope(source, options);
  return runEffect(
    loadTaskInScopeEffect(scope, taskPath).pipe(Effect.provide(catalogSourceFromInstance(source))),
  );
}

export function loadTaskFromYaml(
  yamlText: string,
  source = "task yaml",
): TaskFile {
  const outcome = loadTaskFromYamlOutcome(yamlText, source);
  if (!outcome.ok) throw new Error(outcome.issues[0].message);
  return outcome.value;
}

export async function loadTask(filePath: string): Promise<TaskFile> {
  const outcome = await loadTaskOutcome(filePath);
  if (!outcome.ok) throw new Error(outcome.issues[0].message);
  return outcome.value;
}