import { escapesConfinedRoot } from "../agents/projectRoot.js";
import { assertOwnedCatalogRoot, CatalogPathError } from "./catalogRelativePath.js";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import {
  findTaskInCatalogMulti,
  findTaskInProjectRoot,
  type TaskDetailWithRoot,
} from "./findTaskInCatalog.js";
import { loadTaskOutcome } from "./loadTask.js";
import {
  findCatalogRoot,
  resolveCatalogRoots,
  type ResolveCatalogRootsOptions,
} from "./resolveCatalogRoots.js";
import { parseTaskCheckoutBody, parseTaskGitIdentityBody } from "./createTask.js";
import type { CheckoutDescriptor, TaskGitIdentity } from "../types/task.js";

const OPTIONAL_STRING_KEYS = ["context", "constraints", "repository", "ref"] as const;

type OptionalStringKey = (typeof OPTIONAL_STRING_KEYS)[number];

export type UpdateTaskInput = {
  goal: string;
  optional: Partial<Record<OptionalStringKey, string | null>>;
  checkout?: CheckoutDescriptor | null;
  run_branch_template?: string | null;
  git_identity?: TaskGitIdentity | null;
  input?: Record<string, unknown> | null;
};

export type UpdateTaskParseError = {
  ok: false;
  status: 400;
  error: string;
};

export type UpdateTaskResult =
  | { ok: true; task: TaskDetailWithRoot }
  | {
      ok: false;
      status: 400 | 404 | 409 | 500;
      error: string;
      code?: "unknown_project_root" | "ambiguous_task" | "project_root_not_owned";
      project_roots?: string[];
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseUpdateTaskBody(body: unknown): UpdateTaskInput | UpdateTaskParseError {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "Request body must be an object" };
  }
  if (typeof body.goal !== "string" || body.goal.length === 0) {
    return { ok: false, status: 400, error: "goal is required" };
  }
  const optional: UpdateTaskInput["optional"] = {};
  for (const key of OPTIONAL_STRING_KEYS) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (value === null || value === "") {
      optional[key] = null;
      continue;
    }
    if (typeof value !== "string") {
      return { ok: false, status: 400, error: `${key} must be a string` };
    }
    optional[key] = value;
  }
  const result: UpdateTaskInput = { goal: body.goal, optional };
  if (Object.hasOwn(body, "checkout")) {
    const checkout = body.checkout;
    if (checkout === null || checkout === "") {
      result.checkout = null;
    } else {
      const parsed = parseTaskCheckoutBody(checkout);
      if (!parsed.ok) {
        return { ok: false, status: 400, error: parsed.error };
      }
      result.checkout = parsed.value;
    }
  }
  if (Object.hasOwn(body, "run_branch_template")) {
    const template = body.run_branch_template;
    if (template === null || template === "") {
      result.run_branch_template = null;
    } else if (typeof template !== "string") {
      return { ok: false, status: 400, error: "run_branch_template must be a string" };
    } else {
      result.run_branch_template = template;
    }
  }
  if (Object.hasOwn(body, "git_identity")) {
    const identity = body.git_identity;
    if (identity === null) {
      result.git_identity = null;
    } else {
      const parsed = parseTaskGitIdentityBody(identity);
      if (!parsed.ok) {
        return { ok: false, status: 400, error: parsed.error };
      }
      result.git_identity = parsed.value;
    }
  }
  if (Object.hasOwn(body, "input")) {
    const taskInput = body.input;
    if (taskInput === null) result.input = null;
    else if (taskInput === undefined) {
      /* omit */
    } else if (!isPlainObject(taskInput)) {
      return { ok: false, status: 400, error: "input must be an object" };
    } else result.input = taskInput;
  }
  return result;
}

export async function updateTask(
  options: ResolveCatalogRootsOptions & {
    taskId: string;
    input: UpdateTaskInput;
    projectRootFilter?: string;
  },
): Promise<UpdateTaskResult> {
  const lookup = await findTaskInCatalogMulti({
    ...options,
    projectRootFilter: options.projectRootFilter,
  });
  if (!lookup.ok) {
    if (lookup.status === 409) {
      return {
        ok: false,
        status: 409,
        error: lookup.error,
        code: lookup.code,
        project_roots: lookup.project_roots,
      };
    }
    if (lookup.status === 400) {
      return {
        ok: false,
        status: 400,
        error: lookup.error,
        code: lookup.code,
      };
    }
    return { ok: false, status: 404, error: lookup.error };
  }
  const roots = await resolveCatalogRoots(options);
  const catalogRoot = findCatalogRoot(roots, lookup.task.project_root);
  if (catalogRoot === undefined) {
    return { ok: false, status: 404, error: `Task not found: ${options.taskId}` };
  }
  try {
    await assertOwnedCatalogRoot(options, catalogRoot.path);
  } catch (error) {
    if (!(error instanceof CatalogPathError)) throw error;
    return { ok: false, status: 400, error: error.message, code: "project_root_not_owned" };
  }
  const filePath = path.resolve(catalogRoot.path, lookup.task.path);
  let original: string;
  try {
    original = await readFile(filePath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: message };
  }
  const doc = parseDocument(original);
  if (!doc.contents || typeof doc.contents !== "object") {
    return { ok: false, status: 500, error: "Task YAML must be an object" };
  }
  doc.set("goal", options.input.goal);
  for (const key of OPTIONAL_STRING_KEYS) {
    if (!Object.hasOwn(options.input.optional, key)) continue;
    const value = options.input.optional[key];
    if (value === null || value === "") doc.delete(key);
    else doc.set(key, value);
  }
  if (Object.hasOwn(options.input, "checkout")) {
    const checkout = options.input.checkout;
    if (checkout === null) doc.delete("checkout");
    else if (checkout !== undefined) doc.set("checkout", checkout);
  }
  if (Object.hasOwn(options.input, "run_branch_template")) {
    const template = options.input.run_branch_template;
    if (template === null || template === "") doc.delete("run_branch_template");
    else if (template !== undefined) doc.set("run_branch_template", template);
  }
  if (Object.hasOwn(options.input, "git_identity")) {
    const identity = options.input.git_identity;
    if (identity === null) doc.delete("git_identity");
    else if (identity !== undefined) doc.set("git_identity", identity);
  }
  if (Object.hasOwn(options.input, "input")) {
    const taskInput = options.input.input;
    if (taskInput === null) doc.delete("input");
    else if (taskInput !== undefined) doc.set("input", taskInput);
  }
  const patched = doc.toString();
  const text = patched.endsWith("\n") ? patched : `${patched}\n`;
  try {
    if (escapesConfinedRoot(catalogRoot.path, filePath)) {
      return { ok: false, status: 400, error: "task file must be inside the project root" };
    }
    await writeFile(filePath, text, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: message };
  }
  const outcome = await loadTaskOutcome(filePath);
  if (!outcome.ok) {
    try {
      await writeFile(filePath, original, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 500, error: message };
    }
    return {
      ok: false,
      status: 400,
      error: outcome.issues[0]?.message ?? "Invalid task",
    };
  }
  const task = await findTaskInProjectRoot(catalogRoot.path, options.taskId);
  if (!task) {
    return { ok: false, status: 500, error: "Task updated but not found" };
  }
  return {
    ok: true,
    task: { ...task, project_root: lookup.task.project_root },
  };
}
