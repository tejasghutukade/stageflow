import path from "node:path";
import { yamlObjectFromSource } from "./readYamlFromSource.js";
import {
  CatalogSourceError,
  catalogBasename,
  catalogReadErrorMessage,
  type CatalogPath,
} from "./catalogSource.js";
import { fileLoadScope, resolveScopedReference, type CatalogLoadScope } from "./catalogLoadScope.js";
import { parseAgentField } from "../agent/agentBackend.js";
import type { PayloadSchemaMap } from "../envelope/payloadSchema.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";
import {
  allowLegacyYamlAuthoring,
  dialectWarningForDocument,
  legacyAuthoringRejected,
  presentLegacyKeys,
} from "./legacyYaml.js";
import { parseIndependenceField } from "./independenceField.js";
import { parseModelField } from "./modelField.js";
import type { IndependenceLevel } from "../types/stage.js";
import { yamlParsePosition } from "./yamlParsePosition.js";
import { parseToolRequires, type ToolRequirement } from "./toolRequires.js";
import { parseChannels } from "../channels/stageChannels.js";
import { parseMemoryIdList } from "../memory/ids.js";
import type { StageChannel } from "../types/stage.js";
import {
  classifyYamlDocument,
  collectDocumentKeys,
  mixedDialectIssue,
} from "./yamlDialect.js";

export type RawMergedEntry = {
  raw: unknown;
  declaringPath: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatIncludeCycle(stack: CatalogPath[], nextPath: CatalogPath): string {
  const chain = [...stack, nextPath].map((p) => catalogBasename(p));
  return chain.join(" → ");
}

function readFailureIssue(err: unknown, shown: string): LoadIssue {
  return {
    code: "pipeline.load_error",
    message: catalogReadErrorMessage(err, shown),
    category: "pipeline",
    ...yamlParsePosition(err),
  };
}

async function visitPipelineFile(
  scope: CatalogLoadScope,
  filePath: CatalogPath,
  stack: CatalogPath[],
  idLocations: Map<string, string>,
  entries: RawMergedEntry[],
  warnings: LoadIssue[],
): Promise<LoadOutcome<void>> {
  const absPath = scope.display.toDisplay(filePath);

  if (stack.includes(filePath)) {
    const cycleChain = formatIncludeCycle(stack, filePath);
    return loadFailure([
      {
        code: "pipeline.include_cycle",
        message: `Include cycle detected: ${cycleChain}`,
        category: "pipeline",
      },
    ]);
  }

  let raw: Record<string, unknown>;
  try {
    raw = await yamlObjectFromSource(scope.source, filePath);
  } catch (err) {
    return loadFailure([readFailureIssue(err, absPath)]);
  }

  const dialect = classifyYamlDocument(raw);
  if (dialect === "invalid") {
    return loadFailure([mixedDialectIssue()]);
  }
  const rejected = legacyAuthoringRejected(
    dialect,
    absPath,
    presentLegacyKeys(collectDocumentKeys(raw)),
  );
  if (rejected) return loadFailure([rejected]);
  if (allowLegacyYamlAuthoring()) {
    const warning = dialectWarningForDocument(raw, absPath);
    if (warning) warnings.push(warning);
  }

  const isFragment = stack.length > 0;
  if (isFragment && raw.schemas !== undefined) {
    return loadFailure([
      {
        code: "pipeline.include_invalid",
        message: `Invalid include in ${absPath}: schemas is only allowed on the pipeline file, not on include fragments`,
        category: "pipeline",
      },
    ]);
  }

  const nextStack = [...stack, filePath];

  if (raw.include !== undefined) {
    if (!Array.isArray(raw.include)) {
      return loadFailure([
        {
          code: "pipeline.include_invalid",
          message: `Invalid include in ${absPath}: include must be an array`,
          category: "pipeline",
        },
      ]);
    }

    for (let index = 0; index < raw.include.length; index++) {
      const item = raw.include[index];
      if (!isPlainObject(item) || typeof item.local !== "string" || !item.local) {
        return loadFailure([
          {
            code: "pipeline.include_invalid",
            message: `Invalid include entry at index ${index} in ${absPath}: expected { local: "<path>" }`,
            category: "pipeline",
          },
        ]);
      }

      let includePath: CatalogPath;
      try {
        includePath = resolveScopedReference(scope, filePath, item.local);
      } catch (err) {
        return loadFailure([outsideRootIssue(err, `include entry at index ${index} in ${absPath}`, item.local)]);
      }
      const includeResult = await visitPipelineFile(
        scope,
        includePath,
        nextStack,
        idLocations,
        entries,
        warnings,
      );
      if (!includeResult.ok) return includeResult;
    }
  }

  if (Array.isArray(raw.stages)) {
    for (const entry of raw.stages) {
      if (isPlainObject(entry)) {
        const entryId = typeof entry.id === "string" ? entry.id : undefined;
        if (entryId) {
          const priorPath = idLocations.get(entryId);
          if (priorPath) {
            return loadFailure([
              {
                code: "pipeline.include_duplicate_stage",
                message: `Duplicate stage id "${entryId}" in ${absPath} (also declared in ${priorPath})`,
                category: "pipeline",
              },
            ]);
          }
          idLocations.set(entryId, absPath);
        }
      }

      entries.push({ raw: entry, declaringPath: absPath });
    }
  }

  return loadSuccess(undefined);
}

export function outsideRootIssue(err: unknown, where: string, reference: string): LoadIssue {
  if (err instanceof CatalogSourceError && err.code === "CATALOG_PATH_OUTSIDE_ROOT") {
    return {
      code: "pipeline.load_error",
      message: `Invalid ${where}: "${reference}" must stay inside the project folder`,
      category: "pipeline",
    };
  }
  return {
    code: "pipeline.load_error",
    message: `Invalid ${where}: "${reference}" is not a valid project path`,
    category: "pipeline",
  };
}

export type MergedPipeline = {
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
};

/** Path-based entry point: reads from the real filesystem with no project boundary. */
export async function mergePipelineStages(rootPath: string): Promise<LoadOutcome<MergedPipeline>> {
  const absRoot = path.normalize(path.resolve(rootPath));
  const { scope, anchor } = fileLoadScope(path.parse(absRoot).root, absRoot);
  return mergePipelineStagesFromSource(scope, anchor);
}

export async function mergePipelineStagesFromSource(
  scope: CatalogLoadScope,
  rootCatalogPath: CatalogPath,
): Promise<LoadOutcome<MergedPipeline>> {
  const absRoot = scope.display.toDisplay(rootCatalogPath);

  let raw: Record<string, unknown>;
  try {
    raw = await yamlObjectFromSource(scope.source, rootCatalogPath);
  } catch (err) {
    return loadFailure([readFailureIssue(err, absRoot)]);
  }

  if (typeof raw.id !== "string" || !raw.id) {
    return loadFailure([
      {
        code: "pipeline.invalid_shape",
        message: `Invalid pipeline ${absRoot}: id is required`,
        category: "pipeline",
      },
    ]);
  }

  if (!Array.isArray(raw.stages)) {
    return loadFailure([
      {
        code: "pipeline.invalid_shape",
        message: `Invalid pipeline ${absRoot}: stages[] is required`,
        category: "pipeline",
      },
    ]);
  }

  const pipelineId = raw.id;

  const agentField = parseAgentField(raw.agent);
  if (!agentField.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_agent",
        message: `Invalid pipeline ${absRoot}: ${agentField.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const agent = agentField.value;

  const modelField = parseModelField(raw.model);
  if (!modelField.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_model",
        message: `Invalid pipeline ${absRoot}: ${modelField.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const model = modelField.value;

  const independenceField = parseIndependenceField(raw.independence);
  if (!independenceField.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_independence",
        message: `Invalid pipeline ${absRoot}: ${independenceField.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const independence = independenceField.value;

  const schemasOutcome = parsePipelineSchemas(raw.schemas, absRoot, pipelineId);
  if (!schemasOutcome.ok) return schemasOutcome;
  const schemas = schemasOutcome.value;

  const requiresOutcome = parseToolRequires(raw.requires, `pipeline ${absRoot}`, {
    code: "pipeline.invalid_requires",
    category: "pipeline",
    pipelineId,
  });
  if (!requiresOutcome.ok) return requiresOutcome;
  const requires = requiresOutcome.value;

  const channelsOutcome = parsePipelineChannels(raw.channels, `pipeline ${absRoot}`, pipelineId);
  if (!channelsOutcome.ok) return channelsOutcome;
  const channels = channelsOutcome.value;

  const memoriesOutcome = parsePipelineMemories(raw.memories, `pipeline ${absRoot}`, pipelineId);
  if (!memoriesOutcome.ok) return memoriesOutcome;
  const memories = memoriesOutcome.value;

  const idLocations = new Map<string, string>();
  const entries: RawMergedEntry[] = [];
  const warnings: LoadIssue[] = [];

  const mergeResult = await visitPipelineFile(scope, rootCatalogPath, [], idLocations, entries, warnings);
  if (!mergeResult.ok) return mergeResult;

  if (entries.length === 0) {
    return loadFailure([
      {
        code: "pipeline.invalid_shape",
        message: `Invalid pipeline ${absRoot}: stages must be non-empty`,
        category: "pipeline",
      },
    ]);
  }

  return loadSuccess({
    entries,
    pipelineId,
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(independence !== undefined ? { independence } : {}),
    ...(schemas !== undefined ? { schemas } : {}),
    ...(requires !== undefined ? { requires } : {}),
    ...(channels !== undefined ? { channels } : {}),
    ...(memories !== undefined ? { memories } : {}),
    warnings,
  });
}

/** Synthetic `declaringPath` for stage entries with no backing file. */
export const INLINE_DECLARING_PATH = "<inline pipeline>";

export async function mergeInlinePipelineStages(
  raw: InlinePipelineDefinition,
): Promise<
  LoadOutcome<{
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
  }>
> {
  if (typeof raw.id !== "string" || !raw.id) {
    return loadFailure([
      {
        code: "pipeline.invalid_shape",
        message: `Invalid inline pipeline: id is required`,
        category: "pipeline",
      },
    ]);
  }

  if (!Array.isArray(raw.stages) || raw.stages.length === 0) {
    return loadFailure([
      {
        code: "pipeline.invalid_shape",
        message: `Invalid inline pipeline ${raw.id}: stages must be non-empty`,
        category: "pipeline",
        pipelineId: raw.id,
      },
    ]);
  }

  const pipelineId = raw.id;

  const agentField = parseAgentField(raw.agent);
  if (!agentField.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_agent",
        message: `Invalid inline pipeline ${pipelineId}: ${agentField.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const agent = agentField.value;

  const modelField = parseModelField(raw.model);
  if (!modelField.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_model",
        message: `Invalid inline pipeline ${pipelineId}: ${modelField.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const model = modelField.value;

  const independenceField = parseIndependenceField(raw.independence);
  if (!independenceField.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_independence",
        message: `Invalid inline pipeline ${pipelineId}: ${independenceField.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const independence = independenceField.value;

  const schemasOutcome = parsePipelineSchemas(raw.schemas, "<inline pipeline>", pipelineId);
  if (!schemasOutcome.ok) return schemasOutcome;
  const schemas = schemasOutcome.value;

  const requiresOutcome = parseToolRequires(
    raw.requires,
    `inline pipeline ${pipelineId}`,
    {
      code: "pipeline.invalid_requires",
      category: "pipeline",
      pipelineId,
    },
  );
  if (!requiresOutcome.ok) return requiresOutcome;
  const requires = requiresOutcome.value;

  const channelsOutcome = parsePipelineChannels(raw.channels, `inline pipeline ${pipelineId}`, pipelineId);
  if (!channelsOutcome.ok) return channelsOutcome;
  const channels = channelsOutcome.value;

  const memoriesOutcome = parsePipelineMemories(raw.memories, `inline pipeline ${pipelineId}`, pipelineId);
  if (!memoriesOutcome.ok) return memoriesOutcome;
  const memories = memoriesOutcome.value;

  const entries: RawMergedEntry[] = [];
  for (let index = 0; index < raw.stages.length; index++) {
    const entry = raw.stages[index];
    if (isPlainObject(entry) && typeof entry.uses === "string") {
      return loadFailure([
        {
          code: "pipeline.invalid_shape",
          message: `Invalid inline pipeline ${pipelineId}: stage entry at index ${index} has "uses" — inline pipelines cannot reference external stage files, all stage bodies must be inline`,
          category: "pipeline",
          pipelineId,
        },
      ]);
    }
    entries.push({ raw: entry, declaringPath: INLINE_DECLARING_PATH });
  }

  return loadSuccess({
    entries,
    pipelineId,
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(independence !== undefined ? { independence } : {}),
    ...(schemas !== undefined ? { schemas } : {}),
    ...(requires !== undefined ? { requires } : {}),
    ...(channels !== undefined ? { channels } : {}),
    ...(memories !== undefined ? { memories } : {}),
    warnings: [],
  });
}

function parsePipelineMemories(
  raw: unknown,
  label: string,
  pipelineId: string,
): LoadOutcome<string[] | undefined> {
  const parsed = parseMemoryIdList(raw);
  if (!parsed.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_memories",
        message: `Invalid ${label}: ${parsed.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  return loadSuccess(parsed.value);
}

function parsePipelineChannels(
  raw: unknown,
  label: string,
  pipelineId: string,
): LoadOutcome<StageChannel[] | undefined> {
  if (raw === undefined) return loadSuccess(undefined);
  const parsed = parseChannels(raw);
  if (!parsed.ok) {
    return loadFailure([
      {
        code: "pipeline.invalid_channels",
        message: `Invalid ${label}: ${parsed.message}`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  return loadSuccess(parsed.value);
}

function parsePipelineSchemas(
  raw: unknown,
  absPath: string,
  pipelineId: string,
): LoadOutcome<PayloadSchemaMap | undefined> {
  if (raw === undefined) return loadSuccess(undefined);
  if (!isPlainObject(raw)) {
    return loadFailure([
      {
        code: "pipeline.invalid_shape",
        message: `Invalid pipeline ${absPath}: schemas must be an object`,
        category: "pipeline",
        pipelineId,
      },
    ]);
  }
  const schemas: PayloadSchemaMap = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return loadFailure([
        {
          code: "pipeline.invalid_shape",
          message: `Invalid pipeline ${absPath}: schemas.${name} must be an object`,
          category: "pipeline",
          pipelineId,
        },
      ]);
    }
    schemas[name] = value;
  }
  return loadSuccess(schemas);
}
