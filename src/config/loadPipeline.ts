import { Effect, Result } from "effect";
import { MAX_STAGE_CHANNELS, channelLimitMessage, mergeChannelDefaults, stageChannelLimit } from "../channels/stageChannels.js";
import type { StageChannel } from "../types/stage.js";
import path from "node:path";
import type {
  InlinePipelineDefinition,
  LoadedPipeline,
  PipelineConfig,
  PipelineStageSource,
  ResolvedPipelineDag,
} from "../types/pipeline.js";
import type { CompletionContract } from "../types/completion.js";
import type { IndependenceLevel, StageConfig } from "../types/stage.js";
import {
  compilePayloadSchema,
  expandPayloadSchemaRefs,
  isPayloadSchemaSubset,
  UnresolvedSchemaRefError,
  type PayloadSchemaMap,
} from "../envelope/payloadSchema.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";
import {
  mergeInlinePipelineStages,
  mergePipelineStagesFromSource,
  outsideRootIssue,
  type RawMergedEntry,
} from "./mergePipelineIncludes.js";
import {
  type CatalogPath,
  type CatalogPathDisplay,
  type CatalogSource,
} from "./catalogSource.js";
import { fileLoadScope, resolveScopedReference, sourceLoadScope, type CatalogLoadScope } from "./catalogLoadScope.js";
import {
  normalizePipelineStageEntries,
  toWiringRefs,
} from "./normalizePipelineStageEntry.js";
import { loadStageFromObjectOutcome, loadStageInScope, afterCompletionForStage } from "./loadStage.js";
import { materializeStageModelsInScope } from "./materializeStageModels.js";
import { predecessorEdges } from "./pipelineNeeds.js";
import { resolvePipelineDagFromRefs } from "./resolvePipelineDag.js";
import { attachmentIssuesFromSource, type FunctionUse } from "./loadFunction.js";
import { recoveryRequiresCompletionIssue } from "./parseCompletionContract.js";
import type { ValidationFindingCode } from "./validateCatalog.js";
import { validateCompletionContractForStage } from "./validateCompletionContract.js";
import { applyCloneChains } from "./cloneChain.js";
import {
  collectRouteIfSchemaIssues,
  collectRouteIfIllegalCombos,
  collectRouteAllGatedWarnings,
} from "./routeIf.js";
import { mergeToolRequires, type ToolRequirement } from "./toolRequires.js";
import { withBrowserRequires } from "./stageBrowser.js";
import { runEffect } from "../effect/runEffect.js";

export type { LoadedPipeline } from "../types/pipeline.js";
export type { LoadIssue, LoadOutcome } from "./loadOutcome.js";

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function schemaCompileIssue(
  stageId: string,
  field: "payload_schema" | "clone_input_schema",
  err: unknown,
  pipelineId: string,
): LoadIssue {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof UnresolvedSchemaRefError) {
    return {
      code: "stage.unresolved_schema_ref",
      message: `Pipeline ${pipelineId}: stage "${stageId}" ${field}: ${message}`,
      category: "stage",
      stageId,
    };
  }
  return {
    code: field === "payload_schema" ? "stage.invalid_payload_schema" : "stage.invalid_clone_input_schema",
    message: `Pipeline ${pipelineId}: stage "${stageId}" ${field}: ${message}`,
    category: "stage",
    stageId,
  };
}

function attachPipelineSchemasEffect(
  stages: StageConfig[],
  schemas: PayloadSchemaMap | undefined,
  pipelineId: string,
): Effect.Effect<void, readonly LoadIssue[]> {
  const options = schemas !== undefined ? { schemas } : undefined;
  return Effect.gen(function* () {
    for (const stage of stages) {
      if (stage.payload_schema !== undefined) {
        try {
          compilePayloadSchema(stage.payload_schema, options);
          stage.payload_schema = expandPayloadSchemaRefs(stage.payload_schema, options);
        } catch (err) {
          return yield* Effect.fail([schemaCompileIssue(stage.id, "payload_schema", err, pipelineId)]);
        }
      }
      if (stage.clone_input_schema !== undefined) {
        try {
          compilePayloadSchema(stage.clone_input_schema, options);
          stage.clone_input_schema = expandPayloadSchemaRefs(stage.clone_input_schema, options);
        } catch (err) {
          return yield* Effect.fail([schemaCompileIssue(stage.id, "clone_input_schema", err, pipelineId)]);
        }
      }
    }
    return yield* Effect.succeed(undefined);
  });
}

function attachPipelineSchemas(
  stages: StageConfig[],
  schemas: PayloadSchemaMap | undefined,
  pipelineId: string,
): LoadOutcome<void> {
  return toLoadOutcome(attachPipelineSchemasEffect(stages, schemas, pipelineId));
}

function checkSequentialIoCompatibilityEffect(
  stages: StageConfig[],
  dag: ResolvedPipelineDag,
  pipelineId: string,
  schemas: PayloadSchemaMap | undefined,
): Effect.Effect<void, readonly LoadIssue[]> {
  const stageById = new Map(stages.map((stage) => [stage.id, stage]));
  const nodeById = new Map(dag.nodes.map((node) => [node.id, node]));
  const options = schemas !== undefined ? { schemas } : undefined;

  return Effect.gen(function* () {
    for (const child of stages) {
      const node = nodeById.get(child.id);
      if (!node) continue;
      for (const parentEdge of predecessorEdges(node)) {
        const parentNode = nodeById.get(parentEdge.id);
        if (parentNode?.clone_array_field !== undefined) continue;
        const parent = stageById.get(parentEdge.id);
        if (!parent?.payload_schema || child.clone_input_schema === undefined) continue;
        if (!isPayloadSchemaSubset(child.clone_input_schema, parent.payload_schema, options)) {
          return yield* Effect.fail([
            {
              code: "pipeline.io_incompatible",
              message: `Pipeline ${pipelineId}: stage "${child.id}" io.input is not a structural subset of "${parent.id}" io.output`,
              category: "pipeline",
              pipelineId,
            },
          ] satisfies readonly LoadIssue[]);
        }
      }
    }
    return yield* Effect.succeed(undefined);
  });
}

function checkSequentialIoCompatibility(
  stages: StageConfig[],
  dag: ResolvedPipelineDag,
  pipelineId: string,
  schemas: PayloadSchemaMap | undefined,
): LoadOutcome<void> {
  return toLoadOutcome(checkSequentialIoCompatibilityEffect(stages, dag, pipelineId, schemas));
}

export async function resolvePipelinePath(
  pipelinePath: string,
  cwd: string,
): Promise<string> {
  const resolved = path.normalize(path.resolve(cwd, pipelinePath));
  const { scope, anchor } = fileLoadScope(path.parse(resolved).root, resolved);
  let found = false;
  try {
    found = await scope.source.exists(anchor);
  } catch {
    found = false;
  }
  if (found) return resolved;
  throw new Error(
    `Pipeline file not found: ${resolved}. Pass a filesystem path to --pipeline (e.g. pipelines/hello.pipeline.yaml), not a bare pipeline id.`,
  );
}

/** Synthetic `pipelinePath` for a `LoadedPipeline` built from an inline object with no backing file. */
export const INLINE_PIPELINE_PATH = "<inline>";

function loadPipelineInScopeEffect(
  scope: CatalogLoadScope,
  pipelinePath: CatalogPath,
  requireIo: boolean,
): Effect.Effect<LoadOutcome<LoadedPipeline>> {
  return Effect.gen(function* () {
    const mergeOutcome = yield* Effect.promise(() =>
      mergePipelineStagesFromSource(scope, pipelinePath),
    );
    if (!mergeOutcome.ok) {
      return loadFailure(mergeOutcome.issues);
    }
    return yield* buildLoadedPipelineFromMergeEffect(mergeOutcome.value, {
      scope,
      requireIo,
      pipelinePath: scope.display.toDisplay(pipelinePath),
    });
  });
}

function loadPipelineFromPathEffect(
  pipelinePath: string,
  cwd: string,
  projectRoot: string = cwd,
  requireIo: boolean = true,
): Effect.Effect<LoadOutcome<LoadedPipeline>> {
  return Effect.gen(function* () {
    const normalizedPipelinePath = path.normalize(path.resolve(pipelinePath));
    const { scope, anchor } = fileLoadScope(projectRoot, normalizedPipelinePath);
    return yield* loadPipelineInScopeEffect(scope, anchor, requireIo);
  });
}

export function loadPipelineFromSourceOutcomeEffect(
  source: CatalogSource,
  pipelinePath: CatalogPath,
  options: {
    requireIo?: boolean;
    projectDir?: CatalogPath;
    display?: CatalogPathDisplay;
  } = {},
): Effect.Effect<LoadOutcome<LoadedPipeline>> {
  return Effect.gen(function* () {
    const scope = sourceLoadScope(source, options);
    const present = yield* Effect.promise(async () => {
      try {
        return await source.exists(pipelinePath);
      } catch {
        return false;
      }
    });
    if (!present) {
      return loadFailure([
        {
          code: "pipeline.load_error",
          message: `Pipeline file not found: ${scope.display.toDisplay(pipelinePath)}`,
          category: "pipeline",
        },
      ]);
    }
    return yield* loadPipelineInScopeEffect(scope, pipelinePath, options.requireIo !== false);
  });
}

export async function loadPipelineFromSourceOutcome(
  source: CatalogSource,
  pipelinePath: CatalogPath,
  options: {
    requireIo?: boolean;
    projectDir?: CatalogPath;
    display?: CatalogPathDisplay;
  } = {},
): Promise<LoadOutcome<LoadedPipeline>> {
  return runEffect(loadPipelineFromSourceOutcomeEffect(source, pipelinePath, options));
}

function loadPipelineFromObjectOutcomeEffect(
  raw: InlinePipelineDefinition,
  options: { cwd?: string; projectRoot?: string; requireIo?: boolean; source?: CatalogSource } = {},
): Effect.Effect<LoadOutcome<LoadedPipeline>> {
  return Effect.gen(function* () {
    const projectRoot = options.projectRoot ?? options.cwd ?? process.cwd();
    const requireIo = options.requireIo !== false;
    const mergeOutcome = yield* Effect.promise(() => mergeInlinePipelineStages(raw));
    if (!mergeOutcome.ok) {
      return loadFailure(mergeOutcome.issues);
    }
    return yield* buildLoadedPipelineFromMergeEffect(mergeOutcome.value, {
      scope: options.source !== undefined ? sourceLoadScope(options.source) : fileLoadScope(projectRoot, projectRoot).scope,
      requireIo,
      pipelinePath: INLINE_PIPELINE_PATH,
    });
  });
}

export async function loadPipelineFromObjectOutcome(
  raw: InlinePipelineDefinition,
  options: { cwd?: string; projectRoot?: string; requireIo?: boolean; source?: CatalogSource } = {},
): Promise<LoadOutcome<LoadedPipeline>> {
  return runEffect(loadPipelineFromObjectOutcomeEffect(raw, options));
}

export async function loadPipelineFromObject(
  raw: InlinePipelineDefinition,
  options: { cwd?: string; projectRoot?: string; requireIo?: boolean; source?: CatalogSource } = {},
): Promise<LoadedPipeline> {
  const outcome = await loadPipelineFromObjectOutcome(raw, options);
  if (!outcome.ok) {
    throw new Error(outcome.issues[0].message);
  }
  return outcome.value;
}

function applyPipelineChannelsEffect(
  stage: StageConfig,
  defaults: StageChannel[] | undefined,
  pipelineId: string,
): Effect.Effect<StageConfig, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const channels = mergeChannelDefaults(defaults, stage.channels);
    if (channels === undefined) return yield* Effect.succeed(stage);
    if (channels.length > Math.min(MAX_STAGE_CHANNELS, stageChannelLimit())) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_channels",
          message: `Pipeline ${pipelineId}: stage "${stage.id}" ends up with ${channels.length} channels after merging pipeline defaults, but ${channelLimitMessage()}. Use \`channels: []\` on the stage to drop the pipeline default.`,
          category: "stage",
          stageId: stage.id,
        },
      ] satisfies readonly LoadIssue[]);
    }
    return yield* Effect.succeed({ ...stage, channels });
  });
}

function applyPipelineChannels(
  stage: StageConfig,
  defaults: StageChannel[] | undefined,
  pipelineId: string,
): LoadOutcome<StageConfig> {
  return toLoadOutcome(applyPipelineChannelsEffect(stage, defaults, pipelineId));
}

function buildLoadedPipelineFromMergeEffect(
  merge: {
    entries: RawMergedEntry[];
    pipelineId: string;
    agent?: string;
    model?: string;
    independence?: IndependenceLevel;
    schemas?: PayloadSchemaMap;
    requires?: ToolRequirement[];
    channels?: StageChannel[];
    memories?: string[];
    warnings: LoadIssue[];
  },
  options: { scope: CatalogLoadScope; requireIo: boolean; pipelinePath: string },
): Effect.Effect<LoadOutcome<LoadedPipeline>> {
  return Effect.gen(function* () {
  const { scope, requireIo, pipelinePath } = options;
  const {
    entries: rawEntries,
    pipelineId,
    agent: pipelineAgent,
    model: pipelineModel,
    independence: pipelineIndependence,
    schemas: pipelineSchemas,
    requires: pipelineRequires,
    channels: pipelineChannels,
    memories: pipelineMemories,
    warnings: mergeWarnings,
  } = merge;
  const resolveUses = (declaringPath: string, uses: string): LoadOutcome<string> => {
    try {
      const resolved = resolveScopedReference(scope, scope.display.toCatalog(declaringPath), uses);
      return loadSuccess(scope.display.toDisplay(resolved));
    } catch (err) {
      return loadFailure([outsideRootIssue(err, `uses in ${declaringPath}`, uses)]);
    }
  };
  const ctx = { pipelineId, path: pipelinePath, resolveUses };
  const warnings = [...mergeWarnings];

  const normalizeOutcome = normalizePipelineStageEntries(rawEntries, ctx);
  if (!normalizeOutcome.ok) {
    return loadFailure(normalizeOutcome.issues);
  }

  const normalizedEntries = normalizeOutcome.value;
  const wiringRefs = toWiringRefs(normalizedEntries);

  let stageIds: string[];
  let dag: LoadedPipeline["dag"];
  try {
    const resolved = resolvePipelineDagFromRefs(wiringRefs, ctx);
    stageIds = resolved.stages;
    dag = resolved.dag;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return loadFailure([
      {
        code: "pipeline.dag_error",
        message,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }

  const entryById = new Map(normalizedEntries.map((entry) => [entry.id, entry]));
  const stageSources: Record<string, PipelineStageSource> = {};
  const stages: StageConfig[] = [];
  const fileAfterById = new Map<string, CompletionContract>();

  for (const stageId of stageIds) {
    const entry = entryById.get(stageId);
    if (!entry) {
      return loadFailure([
        {
          code: "pipeline.invalid_shape",
          message: `Pipeline ${pipelineId}: missing normalized entry for stage "${stageId}"`,
          category: "pipeline",
          pipelineId,
        },
      ]);
    }

    if (entry.body.kind === "inline") {
      const inlineOutcome = loadStageFromObjectOutcome(entry.body.raw, {
        entryId: entry.id,
        declaringPath: entry.declaringPath,
        deferSchemaRefs: true,
        requireIo,
      });
      if (!inlineOutcome.ok) {
        return loadFailure(inlineOutcome.issues);
      }
      let stage = inlineOutcome.value;
      if (entry.requires !== undefined) {
        const merged = mergeToolRequires(
          [stage.requires, entry.requires],
          { pipelineId, label: `stage "${entry.id}"` },
        );
        if (!merged.ok) return loadFailure(merged.issues);
        stage = { ...stage, requires: merged.value };
      }
      const inlineRequires = withBrowserRequires(stage, {
        pipelineId,
        stageId: entry.id,
      });
      if (!inlineRequires.ok) return loadFailure(inlineRequires.issues);
      if (inlineRequires.value !== undefined) {
        stage = { ...stage, requires: inlineRequires.value };
      }
      const inlineChannels = applyPipelineChannels(stage, pipelineChannels, pipelineId);
      if (!inlineChannels.ok) return loadFailure(inlineChannels.issues);
      stages.push(inlineChannels.value);
      stageSources[stageId] = { kind: "inline" };
    } else {
      const fileBody = entry.body;
      const stageOutcome = yield* Effect.promise(() =>
        loadStageInScope(scope, scope.display.toCatalog(fileBody.absolutePath), {
          deferSchemaRefs: true,
          requireIo,
        }),
      );
      if (!stageOutcome.ok) {
        if (stageOutcome.issues.some((issue) => issue.code === "catalog.mixed_yaml_dialect")) {
          return loadFailure(stageOutcome.issues);
        }
        return loadFailure([
          {
            code: "pipeline.missing_stage",
            message: `Pipeline ${pipelineId} references missing stage "${stageId}" at ${fileBody.absolutePath}`,
            category: "pipeline",
            pipelineId,
          },
          ...stageOutcome.issues,
        ]);
      }
      if (stageOutcome.issues) warnings.push(...stageOutcome.issues);

      const fileAfter = afterCompletionForStage(stageOutcome.value);
      if (fileAfter && entry.completion) {
        return loadFailure([
          {
            code: "pipeline.invalid_completion",
            message: `Pipeline ${pipelineId}: stage "${stageId}" after-checks come from both body verify and wrapper completion`,
            category: "pipeline",
            pipelineId,
          },
        ]);
      }
      if (fileAfter && !entry.completion) {
        fileAfterById.set(stageId, fileAfter);
      }

      if (stageOutcome.value.id !== entry.id) {
        return loadFailure([
          {
            code: "pipeline.stage_id_mismatch",
            message: `Pipeline ${pipelineId}: stage entry "${entry.id}" in ${entry.declaringPath} uses ${fileBody.path} which declares id "${stageOutcome.value.id}"`,
            category: "pipeline",
            pipelineId,
          },
        ]);
      }

      let stageRequires = stageOutcome.value.requires;
      if (entry.requires !== undefined) {
        const merged = mergeToolRequires(
          [stageRequires, entry.requires],
          { pipelineId, label: `stage "${entry.id}"` },
        );
        if (!merged.ok) return loadFailure(merged.issues);
        stageRequires = merged.value;
      }

      const browser = entry.browser ?? stageOutcome.value.browser;
      const fileRequires = withBrowserRequires(
        { browser, requires: stageRequires },
        { pipelineId, stageId: entry.id },
      );
      if (!fileRequires.ok) return loadFailure(fileRequires.issues);
      stageRequires = fileRequires.value;

      const withChannels = applyPipelineChannels(stageOutcome.value, pipelineChannels, pipelineId);
      if (!withChannels.ok) return loadFailure(withChannels.issues);

      const stage: StageConfig = {
        ...withChannels.value,
        ...(browser !== undefined ? { browser } : {}),
        ...(entry.mcp !== undefined ? { mcp: entry.mcp, mcp_tools: entry.mcp_tools } : {}),
        ...(entry.secrets !== undefined ? { secrets: entry.secrets } : {}),
        ...(stageRequires !== undefined ? { requires: stageRequires } : {}),
      };
      stages.push(stage);
      stageSources[stageId] = { kind: "file", path: fileBody.absolutePath };
    }
  }

  const cloneChainOutcome = applyCloneChains(stages, wiringRefs, dag, pipelineId);
  if (!cloneChainOutcome.ok) return cloneChainOutcome;

  const schemaOutcome = attachPipelineSchemas(stages, pipelineSchemas, pipelineId);
  if (!schemaOutcome.ok) return schemaOutcome;

  const routeIfIssues = [
    ...collectRouteIfSchemaIssues(stages, wiringRefs, pipelineId),
    ...collectRouteIfIllegalCombos(wiringRefs, pipelineId),
  ];
  if (routeIfIssues.length > 0) {
    return loadFailure(routeIfIssues);
  }
  warnings.push(...collectRouteAllGatedWarnings(wiringRefs, pipelineId));

  const ioOutcome = checkSequentialIoCompatibility(
    stages,
    dag,
    pipelineId,
    pipelineSchemas,
  );
  if (!ioOutcome.ok) return ioOutcome;

  if (pipelineModel !== undefined) {
    const inheritingIds = stages
      .filter((stage) => stage.model === undefined)
      .map((stage) => stage.id);
    if (inheritingIds.length > 0) {
      warnings.push({
        code: "pipeline.model_applies",
        message: `Pipeline ${pipelineId}: pipeline-root model now applies to stages that omit model (${inheritingIds.join(", ")})`,
        category: "pipeline",
        pipelineId,
      });
    }
  }

  const materializeOutcome = yield* Effect.promise(() =>
    materializeStageModelsInScope(stages, scope, {
      pipelineModel,
      pipelineIndependence,
      pipelineId,
    }),
  );
  if (!materializeOutcome.ok) {
    return loadFailure(materializeOutcome.issues);
  }
  const loadedStages = pipelineMemories?.length
    ? materializeOutcome.value.map((stage) => ({ ...stage, memories: pipelineMemories }))
    : materializeOutcome.value;

  const pipeline: PipelineConfig = {
    id: pipelineId,
    stages: stageIds,
    ...(pipelineAgent !== undefined ? { agent: pipelineAgent } : {}),
    ...(pipelineModel !== undefined ? { model: pipelineModel } : {}),
    ...(pipelineIndependence !== undefined ? { independence: pipelineIndependence } : {}),
    ...(pipelineSchemas !== undefined ? { schemas: pipelineSchemas } : {}),
    ...(pipelineRequires !== undefined ? { requires: pipelineRequires } : {}),
    ...(pipelineChannels !== undefined ? { channels: pipelineChannels } : {}),
    ...(pipelineMemories !== undefined ? { memories: pipelineMemories } : {}),
  };

  const effectiveRequires = mergeToolRequires(
    [pipelineRequires, ...loadedStages.map((s) => s.requires)],
    { pipelineId },
  );
  if (!effectiveRequires.ok) return loadFailure(effectiveRequires.issues);

  const nodeById = new Map(dag.nodes.map((node) => [node.id, node]));
  for (const [stageId, after] of fileAfterById) {
    const node = nodeById.get(stageId);
    if (node) node.completion = after;
  }
  for (const node of dag.nodes) {
    if (node.recovery !== undefined && node.completion === undefined) {
      return loadFailure([recoveryRequiresCompletionIssue(node.id)]);
    }
  }
  for (const stage of loadedStages) {
    const completion = nodeById.get(stage.id)?.completion;
    const completionOutcome = validateCompletionContractForStage(stage, completion);
    if (!completionOutcome.ok) return loadFailure(completionOutcome.issues);
  }

  const uses: FunctionUse[] = [];
  for (const entry of normalizedEntries) {
    if (entry.routeFunction) {
      uses.push({ kind: "routing", id: entry.routeFunction.id, grants: entry.routeFunction.grants });
    }
  }
  for (const stage of loadedStages) {
    for (const attachment of stage.tools?.functions ?? []) {
      uses.push({ kind: "tool", id: attachment.id, grants: attachment.grants });
    }
  }
  for (const node of dag.nodes) {
    for (const check of node.completion?.checks ?? []) {
      if (check.type === "function") uses.push({ kind: "verification", id: check.function, grants: check.grants });
    }
  }
  for (const stage of loadedStages) {
    for (const check of stage.pre_emit_checks ?? []) {
      if (check.type === "function") uses.push({ kind: "verification", id: check.function, grants: check.grants });
    }
  }
  if (uses.length > 0) {
    const attachmentIssues = yield* Effect.promise(() =>
      attachmentIssuesFromSource(scope.source, scope.projectDir, uses),
    );
    if (attachmentIssues.length > 0) {
      return loadFailure(
        attachmentIssues.map((item) => ({
          code: item.code as ValidationFindingCode,
          message: item.message,
          category: "pipeline" as const,
          pipelineId,
        })),
      );
    }
  }

  return loadSuccess(
    {
      pipeline,
      stages: loadedStages,
      dag,
      pipelinePath,
      stageSources,
    },
    warnings,
  );
  });
}

function loadPipelineOutcomeEffect(
  nameOrPath: string,
  options: { cwd?: string; projectRoot?: string; requireIo?: boolean } = {},
): Effect.Effect<LoadOutcome<LoadedPipeline>> {
  return Effect.gen(function* () {
    const cwd = options.cwd ?? process.cwd();
    const projectRoot = options.projectRoot ?? cwd;
    const pathResult = yield* Effect.result(
      Effect.tryPromise({
        try: () => resolvePipelinePath(nameOrPath, cwd),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }),
    );
    if (Result.isFailure(pathResult)) {
      const message = pathResult.failure.message;
      return loadFailure([
        {
          code: "pipeline.load_error",
          message,
          category: "pipeline",
        },
      ]);
    }
    return yield* loadPipelineFromPathEffect(
      pathResult.success,
      cwd,
      projectRoot,
      options.requireIo !== false,
    );
  });
}

export async function loadPipelineOutcome(
  nameOrPath: string,
  options: { cwd?: string; projectRoot?: string; requireIo?: boolean } = {},
): Promise<LoadOutcome<LoadedPipeline>> {
  return runEffect(loadPipelineOutcomeEffect(nameOrPath, options));
}

export async function loadPipeline(
  nameOrPath: string,
  options: { cwd?: string; projectRoot?: string; requireIo?: boolean } = {},
): Promise<LoadedPipeline> {
  const outcome = await loadPipelineOutcome(nameOrPath, options);
  if (!outcome.ok) {
    throw new Error(outcome.issues[0].message);
  }
  return outcome.value;
}
