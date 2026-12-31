import { escapesConfinedRoot } from "../agents/projectRoot.js";
import { access, mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { CheckoutDescriptor, TaskFile, TaskGitIdentity } from "../types/task.js";
import { getCatalogScanPaths } from "./browseCatalog.js";
import { STAGE_ID_PATTERN } from "./createStage.js";
import type { TaskDetail } from "./findTaskInCatalog.js";
import { loadTaskOutcome } from "./loadTask.js";
import { catalogContextFromStageflow } from "./resolveCatalogContext.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";

const OPTIONAL_STRING_KEYS = ["context", "constraints", "repository", "ref"] as const;

type OptionalStringKey = (typeof OPTIONAL_STRING_KEYS)[number];

export type CreateTaskInput = {
  directory: string;
  id: string;
  goal: string;
  context?: string;
  constraints?: string;
  checkout?: CheckoutDescriptor;
  repository?: string;
  ref?: string;
  run_branch_template?: string;
  git_identity?: TaskGitIdentity;
  input?: Record<string, unknown>;
};

export type CreateTaskParseError = {
  ok: false;
  status: 400;
  error: string;
};

export type CreateTaskResult =
  | { ok: true; task: TaskDetail }
  | { ok: false; status: 400 | 404 | 409 | 500 | 502; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateTaskId(id: string): string | null {
  if (id.length === 0 || id.length > 64) {
    return "id must be 1-64 characters";
  }
  if (!STAGE_ID_PATTERN.test(id)) {
    return "id must be lowercase kebab-case";
  }
  return null;
}

export function parseTaskGitIdentityBody(
  value: unknown,
): { ok: true; value: TaskGitIdentity } | { ok: false; error: string } {
  if (!isPlainObject(value)) {
    return { ok: false, error: "git_identity must be an object" };
  }
  const identity: TaskGitIdentity = {};
  if (Object.hasOwn(value, "name")) {
    if (typeof value.name !== "string") {
      return { ok: false, error: "git_identity.name must be a string" };
    }
    identity.name = value.name;
  }
  if (Object.hasOwn(value, "email")) {
    if (typeof value.email !== "string") {
      return { ok: false, error: "git_identity.email must be a string" };
    }
    identity.email = value.email;
  }
  for (const key of Object.keys(value)) {
    if (key !== "name" && key !== "email") {
      return { ok: false, error: `git_identity has unrecognized key: ${key}` };
    }
  }
  if (identity.name === undefined && identity.email === undefined) {
    return { ok: false, error: "git_identity must include name and/or email" };
  }
  return { ok: true, value: identity };
}

export function parseTaskCheckoutBody(
  value: unknown,
): { ok: true; value: CheckoutDescriptor } | { ok: false; error: string } {
  if (typeof value === "string") {
    return value.length === 0 ? { ok: true, value: "" } : { ok: true, value };
  }
  if (!isPlainObject(value)) {
    return { ok: false, error: "checkout must be a string or an object" };
  }
  const checkout: { branch?: string; base?: string } = {};
  if (Object.hasOwn(value, "branch")) {
    if (typeof value.branch !== "string") {
      return { ok: false, error: "checkout.branch must be a string" };
    }
    checkout.branch = value.branch;
  }
  if (Object.hasOwn(value, "base")) {
    if (typeof value.base !== "string") {
      return { ok: false, error: "checkout.base must be a string" };
    }
    checkout.base = value.base;
  }
  for (const key of Object.keys(value)) {
    if (key !== "branch" && key !== "base") {
      return { ok: false, error: `checkout has unrecognized key: ${key}` };
    }
  }
  return { ok: true, value: checkout };
}

function optionalCreateString(
  body: Record<string, unknown>,
  key: OptionalStringKey,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (!Object.hasOwn(body, key) || body[key] === undefined || body[key] === null) {
    return { ok: true };
  }
  if (typeof body[key] !== "string") {
    return { ok: false, error: `${key} must be a string` };
  }
  if (body[key].length === 0) return { ok: true };
  return { ok: true, value: body[key] };
}

export function parseCreateTaskBody(body: unknown): CreateTaskInput | CreateTaskParseError {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "Request body must be an object" };
  }
  if (typeof body.directory !== "string" || body.directory.trim().length === 0) {
    return { ok: false, status: 400, error: "directory is required" };
  }
  const directory = body.directory.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (directory.length === 0) {
    return { ok: false, status: 400, error: "directory is required" };
  }
  if (typeof body.id !== "string") {
    return { ok: false, status: 400, error: "id is required" };
  }
  const idError = validateTaskId(body.id);
  if (idError) {
    return { ok: false, status: 400, error: idError };
  }
  if (typeof body.goal !== "string" || body.goal.length === 0) {
    return { ok: false, status: 400, error: "goal is required" };
  }

  const input: CreateTaskInput = {
    directory,
    id: body.id,
    goal: body.goal,
  };
  for (const key of OPTIONAL_STRING_KEYS) {
    const parsed = optionalCreateString(body, key);
    if (!parsed.ok) {
      return { ok: false, status: 400, error: parsed.error };
    }
    if (parsed.value !== undefined) input[key] = parsed.value;
  }
  if (Object.hasOwn(body, "checkout")) {
    const checkout = body.checkout;
    if (checkout !== undefined && checkout !== null) {
      const parsed = parseTaskCheckoutBody(checkout);
      if (!parsed.ok) {
        return { ok: false, status: 400, error: parsed.error };
      }
      if (typeof parsed.value === "string") {
        if (parsed.value.length > 0) input.checkout = parsed.value;
      } else {
        input.checkout = parsed.value;
      }
    }
  }
  if (Object.hasOwn(body, "run_branch_template")) {
    const template = body.run_branch_template;
    if (template === undefined || template === null) {
      /* omit */
    } else if (typeof template !== "string") {
      return { ok: false, status: 400, error: "run_branch_template must be a string" };
    } else if (template.length > 0) {
      input.run_branch_template = template;
    }
  }
  if (Object.hasOwn(body, "git_identity")) {
    const identity = body.git_identity;
    if (identity === undefined || identity === null) {
      /* omit */
    } else {
      const parsed = parseTaskGitIdentityBody(identity);
      if (!parsed.ok) {
        return { ok: false, status: 400, error: parsed.error };
      }
      input.git_identity = parsed.value;
    }
  }
  if (Object.hasOwn(body, "input")) {
    const taskInput = body.input;
    if (taskInput === undefined || taskInput === null) {
      return input;
    }
    if (!isPlainObject(taskInput)) {
      return { ok: false, status: 400, error: "input must be an object" };
    }
    input.input = taskInput;
  }
  return input;
}

export function resolveTaskDirectory(projectRoot: string, directory: string): string | null {
  const absDirectory = path.resolve(projectRoot, directory);
  const rel = path.relative(projectRoot, absDirectory);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return absDirectory;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function taskFieldsToYaml(fields: CreateTaskInput): string {
  const doc: Record<string, unknown> = {
    id: fields.id,
    goal: fields.goal,
  };
  for (const key of OPTIONAL_STRING_KEYS) {
    const value = fields[key];
    if (typeof value === "string" && value.length > 0) doc[key] = value;
  }
  if (fields.checkout !== undefined) {
    if (typeof fields.checkout === "string") {
      if (fields.checkout.length > 0) doc.checkout = fields.checkout;
    } else {
      doc.checkout = fields.checkout;
    }
  }
  if (fields.run_branch_template !== undefined && fields.run_branch_template.length > 0) {
    doc.run_branch_template = fields.run_branch_template;
  }
  if (fields.git_identity !== undefined) {
    doc.git_identity = fields.git_identity;
  }
  if (fields.input !== undefined) doc.input = fields.input;
  const text = stringifyYaml(doc, { indent: 2, lineWidth: 0 });
  return text.endsWith("\n") ? text : `${text}\n`;
}

export async function findTaskIdCollision(
  projectRoot: string,
  id: string,
  targetPath: string,
): Promise<string | null> {
  if (await fileExists(targetPath)) {
    return path.relative(projectRoot, targetPath).replace(/\\/g, "/");
  }
  const ctx = catalogContextFromStageflow(await resolveStageflowContext(projectRoot));
  const scanPaths = await getCatalogScanPaths(ctx);
  if (!scanPaths) return null;
  const resolvedTarget = path.resolve(targetPath);
  for (const filePath of scanPaths.taskPaths) {
    if (path.resolve(filePath) === resolvedTarget) continue;
    const outcome = await loadTaskOutcome(filePath);
    if (outcome.ok && outcome.value.id === id) {
      return path.relative(projectRoot, filePath).replace(/\\/g, "/");
    }
  }
  return null;
}

function taskDetail(task: TaskFile, projectRoot: string, filePath: string): TaskDetail {
  return {
    ...task,
    path: path.relative(projectRoot, filePath).replace(/\\/g, "/"),
  };
}

export async function createTask(
  rawProjectRoot: string,
  input: CreateTaskInput,
): Promise<CreateTaskResult> {
  const idError = validateTaskId(input.id);
  if (idError) {
    return { ok: false, status: 400, error: idError };
  }
  const projectRoot = await realpath(rawProjectRoot).catch(() => rawProjectRoot);
  const directory = resolveTaskDirectory(projectRoot, input.directory);
  if (!directory) {
    return { ok: false, status: 400, error: "directory must be inside the project root" };
  }

  const filePath = path.join(directory, `${input.id}.task.yaml`);
  if (escapesConfinedRoot(projectRoot, filePath)) {
    return { ok: false, status: 400, error: "directory must be inside the project root" };
  }
  const collision = await findTaskIdCollision(projectRoot, input.id, filePath);
  if (collision) {
    const targetRel = path.relative(projectRoot, filePath).replace(/\\/g, "/");
    const error =
      collision === targetRel
        ? `Task file already exists (${collision})`
        : `Task id already exists (${collision})`;
    return { ok: false, status: 409, error };
  }

  try {
    await mkdir(directory, { recursive: true });
    await writeFile(filePath, taskFieldsToYaml(input), "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: message };
  }

  const outcome = await loadTaskOutcome(filePath);
  if (!outcome.ok) {
    await unlink(filePath).catch(() => {});
    return {
      ok: false,
      status: 400,
      error: outcome.issues[0]?.message ?? "Invalid task",
    };
  }
  return { ok: true, task: taskDetail(outcome.value, projectRoot, filePath) };
}
