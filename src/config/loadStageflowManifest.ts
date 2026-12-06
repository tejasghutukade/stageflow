import path from "node:path";
import { Effect, Result } from "effect";
import {
  catalogReadErrorMessage,
  joinCatalogPath,
  type CatalogPath,
  type CatalogPathDisplay,
  type CatalogSource,
} from "./catalogSource.js";
import { fileLoadScope, sourceLoadScope, type CatalogLoadScope } from "./catalogLoadScope.js";
import { parse as parseYaml } from "yaml";
import { parseAgentField } from "../agent/agentBackend.js";
import type {
  LoadedManifest,
  StageflowManifest,
  StageflowManifestCatalog,
} from "../types/stageflowManifest.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";
import { yamlParsePosition } from "./yamlParsePosition.js";
import { parseIndependenceField } from "./independenceField.js";
import { parseModelField } from "./modelField.js";
import { runEffect } from "../effect/runEffect.js";

const DEFAULT_PIPELINE_PATTERN = "*.pipeline.yaml";
const DEFAULT_TASK_PATTERN = "*.task.yaml";
const DEFAULT_TRIGGER_PATTERN = "*.trigger.yaml";
const DEFAULT_EVAL_PATTERN = "*.eval.yaml";
const DEFAULT_DATASET_PATTERNS = ["*.dataset.jsonl", "*.dataset.json", "*.dataset.csv"];

export function manifestPathForProject(projectRoot: string): string {
  return path.join(projectRoot, "stageflow.yaml");
}

function catalogIssue(code: string, message: string): LoadIssue {
  return { code, message, category: "catalog" };
}

function normalizeEntryPath(entry: string): string {
  return entry.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function parseStringArray(
  raw: unknown,
  field: string,
  issues: LoadIssue[],
): string[] | null {
  if (!Array.isArray(raw)) {
    issues.push(catalogIssue("catalog.manifest_invalid", `catalog.${field} must be an array`));
    return null;
  }
  const entries: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push(
        catalogIssue(
          "catalog.manifest_invalid",
          `catalog.${field} entries must be non-empty strings`,
        ),
      );
      return null;
    }
    const normalized = normalizeEntryPath(item.trim());
    if (path.isAbsolute(normalized)) {
      issues.push(
        catalogIssue(
          "catalog.manifest_invalid",
          `catalog.${field} entries must be repo-relative paths`,
        ),
      );
      return null;
    }
    entries.push(normalized);
  }
  return entries;
}

function parseDatasetPattern(raw: unknown): string[] | null {
  const entries = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  if (entries === null || entries.length === 0) {
    return null;
  }
  const parsed: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      return null;
    }
    parsed.push(entry.trim());
  }
  return parsed;
}

function parsePatterns(
  raw: unknown,
  issues: LoadIssue[],
): { pipeline: string; task: string; trigger: string; eval: string; dataset: string[] } {
  const defaults = {
    pipeline: DEFAULT_PIPELINE_PATTERN,
    task: DEFAULT_TASK_PATTERN,
    trigger: DEFAULT_TRIGGER_PATTERN,
    eval: DEFAULT_EVAL_PATTERN,
    dataset: DEFAULT_DATASET_PATTERNS,
  };
  if (raw === undefined || raw === null) {
    return defaults;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    issues.push(
      catalogIssue("catalog.manifest_invalid", "catalog.patterns must be an object"),
    );
    return defaults;
  }
  const record = raw as Record<string, unknown>;
  const pipeline =
    record.pipeline === undefined
      ? defaults.pipeline
      : typeof record.pipeline === "string" && record.pipeline.trim().length > 0
        ? record.pipeline.trim()
        : null;
  const task =
    record.task === undefined
      ? defaults.task
      : typeof record.task === "string" && record.task.trim().length > 0
        ? record.task.trim()
        : null;
  const trigger =
    record.trigger === undefined
      ? defaults.trigger
      : typeof record.trigger === "string" && record.trigger.trim().length > 0
        ? record.trigger.trim()
        : null;
  const evalPattern =
    record.eval === undefined
      ? defaults.eval
      : typeof record.eval === "string" && record.eval.trim().length > 0
        ? record.eval.trim()
        : null;
  const dataset =
    record.dataset === undefined ? defaults.dataset : parseDatasetPattern(record.dataset);
  if (pipeline === null) {
    issues.push(
      catalogIssue("catalog.manifest_invalid", "catalog.patterns.pipeline must be a string"),
    );
  }
  if (task === null) {
    issues.push(
      catalogIssue("catalog.manifest_invalid", "catalog.patterns.task must be a string"),
    );
  }
  if (trigger === null) {
    issues.push(
      catalogIssue("catalog.manifest_invalid", "catalog.patterns.trigger must be a string"),
    );
  }
  if (evalPattern === null) {
    issues.push(
      catalogIssue("catalog.manifest_invalid", "catalog.patterns.eval must be a string"),
    );
  }
  if (dataset === null) {
    issues.push(
      catalogIssue(
        "catalog.manifest_invalid",
        "catalog.patterns.dataset must be a non-empty string or an array of non-empty strings",
      ),
    );
  }
  return {
    pipeline: pipeline ?? defaults.pipeline,
    task: task ?? defaults.task,
    trigger: trigger ?? defaults.trigger,
    eval: evalPattern ?? defaults.eval,
    dataset: dataset ?? defaults.dataset,
  };
}

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function parseStageflowManifestOutcomeEffect(
  yamlText: string,
  manifestPath: string,
  projectRoot: string,
): Effect.Effect<LoadedManifest, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: () => parseYaml(yamlText),
      catch: (err): readonly LoadIssue[] => [
        { ...catalogIssue("catalog.manifest_load_error", err instanceof Error ? err.message : String(err)), ...yamlParsePosition(err) },
      ],
    });

    const issues: LoadIssue[] = [];
    const record = raw as Record<string, unknown> | null | undefined;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return yield* Effect.fail([
        catalogIssue("catalog.manifest_invalid", "stageflow.yaml must be a mapping"),
      ]);
    }

    if (record.version !== 1) {
      issues.push(
        catalogIssue("catalog.manifest_invalid", `Unsupported manifest version: ${record.version}`),
      );
    }

    const catalogRaw = record.catalog;
    if (
      catalogRaw === undefined ||
      typeof catalogRaw !== "object" ||
      catalogRaw === null ||
      Array.isArray(catalogRaw)
    ) {
      issues.push(catalogIssue("catalog.manifest_invalid", "catalog object is required"));
      if (issues.length > 0) {
        return yield* Effect.fail(issues);
      }
    }

    const catalogRecord = catalogRaw as Record<string, unknown>;
    const pipelines = parseStringArray(catalogRecord.pipelines, "pipelines", issues);
    const tasks = parseStringArray(catalogRecord.tasks, "tasks", issues);
    const excludeRaw = catalogRecord.exclude;
    let exclude: string[] | undefined;
    if (excludeRaw !== undefined) {
      const parsed = parseStringArray(excludeRaw, "exclude", issues);
      if (parsed !== null) {
        exclude = parsed;
      }
    }

    const triggersRaw = catalogRecord.triggers;
    let triggers: string[] | undefined;
    if (triggersRaw !== undefined) {
      const parsed = parseStringArray(triggersRaw, "triggers", issues);
      if (parsed !== null) {
        triggers = parsed;
      }
    }

    const evalsRaw = catalogRecord.evals;
    let evals: string[] | undefined;
    if (evalsRaw !== undefined) {
      const parsed = parseStringArray(evalsRaw, "evals", issues);
      if (parsed !== null) {
        evals = parsed;
      }
    }

    const datasetsRaw = catalogRecord.datasets;
    let datasets: string[] | undefined;
    if (datasetsRaw !== undefined) {
      const parsed = parseStringArray(datasetsRaw, "datasets", issues);
      if (parsed !== null) {
        datasets = parsed;
      }
    }

    const patterns = parsePatterns(catalogRecord.patterns, issues);

    let agent: string | undefined;
    const agentField = parseAgentField(record.agent);
    if (!agentField.ok) {
      issues.push(catalogIssue("catalog.manifest_invalid", agentField.message));
    } else {
      agent = agentField.value;
    }

    let model: string | undefined;
    const modelField = parseModelField(record.model);
    if (!modelField.ok) {
      issues.push(catalogIssue("catalog.manifest_invalid", modelField.message));
    } else {
      model = modelField.value;
    }

    let independence: StageflowManifest["independence"];
    const independenceField = parseIndependenceField(record.independence);
    if (!independenceField.ok) {
      issues.push(catalogIssue("catalog.manifest_invalid", independenceField.message));
    } else {
      independence = independenceField.value;
    }

    if (issues.length > 0) {
      return yield* Effect.fail(issues);
    }

    if (pipelines === null || tasks === null) {
      return yield* Effect.fail(issues);
    }

    const catalog: StageflowManifestCatalog = { pipelines, tasks };
    if (exclude !== undefined) {
      catalog.exclude = exclude;
    }
    if (triggers !== undefined) {
      catalog.triggers = triggers;
    }
    if (evals !== undefined) {
      catalog.evals = evals;
    }
    if (datasets !== undefined) {
      catalog.datasets = datasets;
    }
    if (catalogRecord.patterns !== undefined) {
      catalog.patterns = {};
      if (typeof (catalogRecord.patterns as Record<string, unknown>).pipeline === "string") {
        catalog.patterns.pipeline = patterns.pipeline;
      }
      if (typeof (catalogRecord.patterns as Record<string, unknown>).task === "string") {
        catalog.patterns.task = patterns.task;
      }
      if (typeof (catalogRecord.patterns as Record<string, unknown>).trigger === "string") {
        catalog.patterns.trigger = patterns.trigger;
      }
      if (typeof (catalogRecord.patterns as Record<string, unknown>).eval === "string") {
        catalog.patterns.eval = patterns.eval;
      }
      const datasetRaw = (catalogRecord.patterns as Record<string, unknown>).dataset;
      if (typeof datasetRaw === "string") {
        catalog.patterns.dataset = patterns.dataset[0];
      } else if (Array.isArray(datasetRaw)) {
        catalog.patterns.dataset = patterns.dataset;
      }
    }

    const manifest: StageflowManifest = {
      version: 1,
      catalog,
      ...(agent !== undefined ? { agent } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(independence !== undefined ? { independence } : {}),
    };
    return {
      path: manifestPath,
      projectRoot,
      manifest,
      patterns,
    };
  });
}

export function parseStageflowManifestOutcome(
  yamlText: string,
  manifestPath: string,
  projectRoot: string,
): LoadOutcome<LoadedManifest> {
  return toLoadOutcome(parseStageflowManifestOutcomeEffect(yamlText, manifestPath, projectRoot));
}

function loadStageflowManifestInScopeEffect(
  scope: CatalogLoadScope,
): Effect.Effect<LoadOutcome<LoadedManifest>, never, never> {
  return Effect.gen(function* () {
    const manifestCatalog = joinCatalogPath(scope.projectDir, "stageflow.yaml");
    const manifestPath = scope.display.toDisplay(manifestCatalog);
    const projectRoot = scope.display.toDisplay(scope.projectDir);

    const existsResult = yield* Effect.result(
      Effect.tryPromise({
        try: async () => {
          if (!(await scope.source.exists(manifestCatalog))) throw new Error("missing");
          return true;
        },
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }),
    );
    if (Result.isFailure(existsResult)) {
      return loadFailure([
        catalogIssue("catalog.manifest_load_error", `Manifest not found: ${manifestPath}`),
      ]);
    }

    const readResult = yield* Effect.result(
      Effect.tryPromise({
        try: () => scope.source.readText(manifestCatalog),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }),
    );
    if (Result.isFailure(readResult)) {
      return loadFailure([
        catalogIssue("catalog.manifest_load_error", catalogReadErrorMessage(readResult.failure, manifestPath)),
      ]);
    }

    return parseStageflowManifestOutcome(readResult.success, manifestPath, projectRoot);
  });
}

export async function loadStageflowManifestOutcome(
  projectRoot: string,
): Promise<LoadOutcome<LoadedManifest>> {
  const { scope } = fileLoadScope(projectRoot, projectRoot);
  return runEffect(loadStageflowManifestInScopeEffect(scope));
}

export async function loadStageflowManifestFromSourceOutcome(
  source: CatalogSource,
  options: { projectDir?: CatalogPath; display?: CatalogPathDisplay } = {},
): Promise<LoadOutcome<LoadedManifest>> {
  return loadStageflowManifestInScope(sourceLoadScope(source, options));
}

export async function loadStageflowManifestInScope(
  scope: CatalogLoadScope,
): Promise<LoadOutcome<LoadedManifest>> {
  return runEffect(loadStageflowManifestInScopeEffect(scope));
}