import { access, mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Cron } from "croner";
import { stringify as stringifyYaml } from "yaml";
import type { TriggerEvent, TriggerSchedule } from "../types/trigger.js";
import { STAGE_ID_PATTERN } from "./createStage.js";
import { getCatalogScanPaths } from "./browseCatalog.js";
import { catalogContextFromStageflow } from "./resolveCatalogContext.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import { secretRefError, triggerSourceTakesSecret } from "./triggerSecret.js";
import { githubMatchActionError } from "./githubTriggerAction.js";
import { loadTriggerOutcome } from "./loadTrigger.js";
import { collectPipelineIdsFromPaths, collectTaskIdsFromPaths } from "./validateCatalog.js";
import { findCatalogPathById } from "../runtime/triggerCatalog.js";
import {
  DEFAULT_TRIGGER_SAVE_DIRECTORY,
  ensureCatalogScanRoot,
  normalizeCatalogDir,
  triggerDirectoryRejected,
} from "./ensureCatalogScanRoot.js";
import type { TriggerListItem } from "./triggerCatalog.js";
import type { ValidationFinding } from "./validateCatalog.js";

export type CreateTriggerInput = {
  directory: string;
  id: string;
  pipeline: string;
  task?: string;
  kind: "manual" | "schedule" | "event";
  schedule?: TriggerSchedule;
  event?: TriggerEvent;
  enabled?: boolean;
};

export type CreateTriggerParseError = {
  ok: false;
  status: 400;
  error: string;
};

export type CreateTriggerResult =
  | { ok: true; trigger: TriggerListItem; warnings?: ValidationFinding[] }
  | { ok: false; status: 400 | 409 | 422 | 500; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateTriggerId(id: string): string | null {
  if (id.length === 0 || id.length > 64) {
    return "id must be 1-64 characters";
  }
  if (!STAGE_ID_PATTERN.test(id)) {
    return "id must be lowercase kebab-case";
  }
  return null;
}

type ParsedField<T> = { ok: true; value: T | undefined } | { ok: false; message: string };

export function parseScheduleField(raw: unknown): ParsedField<TriggerSchedule> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) {
    return { ok: false, message: "schedule must be an object" };
  }
  if (typeof raw.cron !== "string" || raw.cron.trim().length === 0) {
    return { ok: false, message: "schedule.cron is required" };
  }
  if (raw.timezone !== undefined && typeof raw.timezone !== "string") {
    return { ok: false, message: "schedule.timezone must be a string" };
  }
  return {
    ok: true,
    value: {
      cron: raw.cron,
      ...(typeof raw.timezone === "string" ? { timezone: raw.timezone } : {}),
    },
  };
}

export function parseEventField(raw: unknown): ParsedField<TriggerEvent> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) {
    return { ok: false, message: "event must be an object" };
  }
  if (typeof raw.source !== "string" || raw.source.trim().length === 0) {
    return { ok: false, message: "event.source is required" };
  }
  if (raw.match !== undefined && !isPlainObject(raw.match)) {
    return { ok: false, message: "event.match must be an object" };
  }
  if (raw.config !== undefined && !isPlainObject(raw.config)) {
    return { ok: false, message: "event.config must be an object" };
  }
  const match = isPlainObject(raw.match) ? raw.match : undefined;
  if (triggerSourceTakesSecret(raw.source)) {
    const refError = secretRefError(isPlainObject(raw.config) ? raw.config.secretRef : undefined);
    if (refError !== null) return { ok: false, message: refError };
  }
  const actionError = githubMatchActionError(raw.source, match);
  if (actionError !== undefined) {
    return { ok: false, message: actionError };
  }
  return {
    ok: true,
    value: {
      source: raw.source,
      ...(match !== undefined ? { match } : {}),
      ...(isPlainObject(raw.config) ? { config: raw.config } : {}),
    },
  };
}

export function parseCreateTriggerBody(
  body: unknown,
): CreateTriggerInput | CreateTriggerParseError {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "Request body must be an object" };
  }

  const directory =
    typeof body.directory === "string" && body.directory.trim()
      ? body.directory.trim().replace(/\\/g, "/")
      : DEFAULT_TRIGGER_SAVE_DIRECTORY;

  if (typeof body.id !== "string") {
    return { ok: false, status: 400, error: "id is required" };
  }
  const idError = validateTriggerId(body.id);
  if (idError) {
    return { ok: false, status: 400, error: idError };
  }

  if (typeof body.pipeline !== "string" || !body.pipeline.trim()) {
    return { ok: false, status: 400, error: "pipeline is required" };
  }
  if (body.task !== undefined && (typeof body.task !== "string" || !body.task.trim())) {
    return { ok: false, status: 400, error: "task must be a non-empty string" };
  }

  if (body.kind !== "manual" && body.kind !== "schedule" && body.kind !== "event") {
    return {
      ok: false,
      status: 400,
      error: "kind must be one of: manual, schedule, event",
    };
  }

  const schedule = parseScheduleField(body.schedule);
  if (!schedule.ok) {
    return { ok: false, status: 400, error: schedule.message };
  }
  const event = parseEventField(body.event);
  if (!event.ok) {
    return { ok: false, status: 400, error: event.message };
  }

  if (body.kind === "schedule" && schedule.value === undefined) {
    return { ok: false, status: 400, error: "schedule.cron is required for kind=schedule" };
  }
  if (body.kind === "event" && event.value === undefined) {
    return { ok: false, status: 400, error: "event.source is required for kind=event" };
  }

  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return { ok: false, status: 400, error: "enabled must be a boolean" };
  }

  return {
    directory,
    id: body.id,
    pipeline: body.pipeline,
    ...(typeof body.task === "string" ? { task: body.task } : {}),
    kind: body.kind,
    ...(schedule.value !== undefined ? { schedule: schedule.value } : {}),
    ...(event.value !== undefined ? { event: event.value } : {}),
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
  };
}

function resolveDirectory(projectRoot: string, directory: string): string | null {
  const absDirectory = path.resolve(projectRoot, directory);
  const rel = path.relative(projectRoot, absDirectory);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return absDirectory;
}

export function scheduleCronError(schedule: TriggerSchedule): string | null {
  try {
    new Cron(
      schedule.cron,
      schedule.timezone !== undefined ? { timezone: schedule.timezone } : {},
    );
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Invalid schedule.cron: ${message}`;
  }
}

async function triggerReferenceErrorWithoutManifest(
  projectRoot: string,
  pipeline: string,
  task: string | undefined,
): Promise<string | null> {
  const pipelinePath = path.join(projectRoot, "pipelines", `${pipeline}.pipeline.yaml`);
  const pipelineIds = await collectPipelineIdsFromPaths([pipelinePath]);
  if (!pipelineIds.has(pipeline)) {
    return `Trigger references unknown pipeline "${pipeline}"`;
  }
  if (task !== undefined) {
    const taskPath = path.join(projectRoot, "tasks", `${task}.task.yaml`);
    const taskIds = await collectTaskIdsFromPaths([taskPath]);
    if (!taskIds.has(task)) {
      return `Trigger references unknown task "${task}"`;
    }
  }
  return null;
}

function fsCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export async function triggerReferenceError(
  scanPaths: { pipelinePaths: string[]; taskPaths: string[] },
  pipeline: string,
  task: string | undefined,
): Promise<string | null> {
  const pipelineIds = await collectPipelineIdsFromPaths(scanPaths.pipelinePaths);
  if (!pipelineIds.has(pipeline)) {
    return `Trigger references unknown pipeline "${pipeline}"`;
  }
  if (task !== undefined) {
    const taskIds = await collectTaskIdsFromPaths(scanPaths.taskPaths);
    if (!taskIds.has(task)) {
      return `Trigger references unknown task "${task}"`;
    }
  }
  return null;
}

function triggerInputToYaml(input: CreateTriggerInput, enabled: boolean): string {
  const doc: Record<string, unknown> = {
    id: input.id,
    pipeline: input.pipeline,
    ...(input.task !== undefined ? { task: input.task } : {}),
    kind: input.kind,
  };
  if (input.kind === "schedule" && input.schedule) {
    doc.schedule = input.schedule;
  }
  if (input.kind === "event" && input.event) {
    doc.event = input.event;
  }
  doc.enabled = enabled;
  return stringifyYaml(doc);
}

export async function createTrigger(
  rawProjectRoot: string,
  input: CreateTriggerInput,
): Promise<CreateTriggerResult> {
  const idError = validateTriggerId(input.id);
  if (idError) {
    return { ok: false, status: 400, error: idError };
  }

  const projectRoot = await realpath(rawProjectRoot).catch(() => rawProjectRoot);

  const directory = resolveDirectory(projectRoot, input.directory);
  if (!directory) {
    return { ok: false, status: 400, error: "directory must be inside the project root" };
  }

  const stageflowCtx = await resolveStageflowContext(projectRoot);
  const relDirForCheck = normalizeCatalogDir(path.relative(projectRoot, directory).replace(/\\/g, "/"));
  const triggerRoots =
    stageflowCtx.manifestStatus === "ok" && stageflowCtx.manifest !== null
      ? stageflowCtx.manifest.manifest.catalog.triggers
      : undefined;
  const dirReject = triggerDirectoryRejected(relDirForCheck, triggerRoots);
  if (dirReject) {
    return { ok: false, status: 422, error: dirReject };
  }

  const ctx = catalogContextFromStageflow(stageflowCtx);
  const scanPaths = await getCatalogScanPaths(ctx);
  const manifestMissing = stageflowCtx.manifestStatus === "missing";

  const filePath = path.join(directory, `${input.id}.trigger.yaml`);
  const relPath = path.relative(projectRoot, filePath).replace(/\\/g, "/");

  if (scanPaths) {
    const collisionPath = await findCatalogPathById(scanPaths.triggerPaths, input.id);
    if (collisionPath) {
      return {
        ok: false,
        status: 409,
        error: `Trigger id already exists (${path.relative(projectRoot, collisionPath).replace(/\\/g, "/")})`,
      };
    }

    const refError = await triggerReferenceError(scanPaths, input.pipeline, input.task);
    if (refError) {
      return { ok: false, status: 422, error: refError };
    }
  } else if (manifestMissing) {
    try {
      await access(filePath);
      return {
        ok: false,
        status: 409,
        error: `Trigger id already exists (${relPath})`,
      };
    } catch (err) {
      if (fsCode(err) !== "ENOENT") {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, status: 500, error: message };
      }
    }
    const refError = await triggerReferenceErrorWithoutManifest(projectRoot, input.pipeline, input.task);
    if (refError) {
      return { ok: false, status: 422, error: refError };
    }
  } else {
    return {
      ok: false,
      status: 422,
      error: "Catalog manifest not found; cannot validate trigger references",
    };
  }

  if (input.kind === "schedule") {
    if (!input.schedule) {
      return { ok: false, status: 422, error: "schedule.cron is required for kind=schedule" };
    }
    const cronError = scheduleCronError(input.schedule);
    if (cronError) {
      return { ok: false, status: 422, error: cronError };
    }
  }

  const enabled = input.enabled ?? true;

  try {
    await mkdir(directory, { recursive: true });
    await writeFile(filePath, triggerInputToYaml(input, enabled), { encoding: "utf8", flag: "wx" });
  } catch (err) {
    const code = err !== null && typeof err === "object" && "code" in err ? err.code : undefined;
    if (code === "EEXIST") {
      return {
        ok: false,
        status: 409,
        error: `Trigger id already exists (${relPath})`,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: message };
  }

  const loadOutcome = await loadTriggerOutcome(filePath);
  if (!loadOutcome.ok) {
    await unlink(filePath).catch(() => {});
    return {
      ok: false,
      status: 500,
      error: loadOutcome.issues[0]?.message ?? "Failed to load created trigger",
    };
  }

  const relDir = normalizeCatalogDir(path.relative(projectRoot, directory).replace(/\\/g, "/"));
  const catalog = await ensureCatalogScanRoot(projectRoot, relDir, ["triggers"]);

  return {
    ok: true,
    trigger: {
      ...loadOutcome.value,
      definition_ref: relPath,
      project_root: projectRoot,
    },
    ...(catalog.warning !== undefined ? { warnings: [catalog.warning] } : {}),
  };
}
