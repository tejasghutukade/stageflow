import { nameInUse } from "./nameInUse.js";
import { workspaceCatalogPath } from "../project/workspaceCatalog.js";
import { escapesConfinedRoot } from "../agents/projectRoot.js";
import { randomBytes } from "node:crypto";
import type { MemoryStorePort } from "../memory/store.js";
import { realpathSync } from "node:fs";
import { readdir, access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { tmpdir } from "node:os";
import path from "node:path";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import type { StageGateKind } from "../types/stage.js";
import { copyFunctionCatalog } from "./loadFunction.js";
import { loadPipelineOutcome } from "./loadPipeline.js";
import type { PipelineListing } from "./listConfig.js";
import { parseTaskFile } from "./loadTask.js";
import { commitPackageFiles, contentHash, withPackageDirLock } from "./atomicWrite.js";
import { callerMayWriteCatalogPath, HOST_CONFIG_FILE_REFUSAL } from "./hostConfigFileScope.js";
import { renderCatalogYaml } from "./preserveCatalogYaml.js";
import { stringifyTargetYaml } from "./printTargetYaml.js";
import { readYamlObject } from "./readYamlObject.js";
import {
  buildValidationResult,
  findingsFromLoadIssues,
  loadPipelineValidated,
  validatePipeline,
  type ValidationFinding,
  type ValidationResult,
} from "./validateCatalog.js";
import {
  normalizeDraftCatalogFilenames,
  taskIdFromDraftTask,
} from "./workshopCatalogFilenames.js";
import { reconcileWorkshopCatalogPackageDir } from "./workshopCatalogRepair.js";

export type DraftStageArtifact = {
  path: string;
  body: Record<string, unknown>;
};

export type DraftPackage = {
  pipeline: {
    id: string;
    stages: Array<Record<string, unknown>>;
    agent?: unknown;
    model?: unknown;
    schemas?: unknown;
    requires?: unknown;
    channels?: unknown;
    memories?: unknown;
  };
  stages?: DraftStageArtifact[];
  task?: {
    filename: string;
    body: Record<string, unknown>;
    /** Project-relative path the task was loaded from; a save writes it back there instead of into the package. */
    path?: string;
  };
};

export type ValidateDraftPackageOptions = {
  cwd?: string;
  projectRoot?: string;
  strict?: boolean;
  /** Where the pipeline's memories are looked up. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  validateBeside?: {
    packageDirectory: string;
    renderedPipelineYaml: string;
  };
};

/** Content hashes of package files, keyed by project-relative path. */
export type DraftFileHashes = {
  files: Record<string, string>;
};

export const DRAFT_FILE_CHANGED_MESSAGE =
  "The file changed on disk since you opened it.";

export type OverwriteDraftPackageInput = {
  directory: string;
  draft: DraftPackage;
  pipelineFilename?: string;
  /**
   * Escape hatch for Workshop “Save invalid anyway” (ticket 07).
   * When true, skips the validate gate and writes the package as-is.
   */
  allowInvalid?: boolean;
  /**
   * Hashes from the last load or save. When set, a file that changed on disk
   * refuses the overwrite instead of being replaced.
   */
  baseHashes?: DraftFileHashes;
};

export type CreateDraftPackageInput = OverwriteDraftPackageInput;

export type DraftPackageWriteResult =
  | {
      ok: true;
      pipeline: PipelineListing;
      pipelinePath: string;
      stagePaths: string[];
      taskPath?: string;
      fileHashes: DraftFileHashes;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 422 | 500;
      error: string;
      code?: "FILE_CHANGED";
      fileHashes?: DraftFileHashes;
      findings?: ValidationFinding[];
    };

export type OverwriteDraftPackageResult = DraftPackageWriteResult;
export type CreateDraftPackageResult = DraftPackageWriteResult;

export type DraftPackageDestination = {
  directory: string;
  pipelineFilename: string;
};

export type LoadDraftPackageOptions = {
  /** When set, attach this task file into the draft. Otherwise task stays absent. */
  taskPath?: string;
};

export type LoadDraftPackageResult =
  | {
      ok: true;
      draft: DraftPackage;
      destination: DraftPackageDestination;
      pipelinePath: string;
      taskPath?: string;
      fileHashes: DraftFileHashes;
      hasInclude: boolean;
    }
  | {
      ok: false;
      status: 400 | 404;
      error: string;
    };

export type DraftTaskArtifact = {
  filename: string;
  body: Record<string, unknown>;
  /** Project-relative path the task was loaded from. */
  path?: string;
};

export type LoadTaskArtifactResult =
  | {
      ok: true;
      task: DraftTaskArtifact;
      taskPath: string;
    }
  | {
      ok: false;
      status: 400 | 404;
      error: string;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeStageRelPath(stagePath: string): string {
  return stagePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function pathContainsNul(value: string): boolean {
  return value.includes("\0");
}

function pipelineIdHasPathSeparator(id: string): boolean {
  return id.includes("/") || id.includes("\\");
}

/** The real path of `target`'s nearest existing ancestor, with the missing remainder appended. */
function realpathOfNearest(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(existing), ...rest.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

async function resolveStageWritePath(
  projectRoot: string,
  packageDirectory: string,
  stagePath: string,
): Promise<{ ok: true; absPath: string } | { ok: false; error: string }> {
  const rel = normalizeStageRelPath(stagePath);
  if (!rel || pathContainsNul(rel)) {
    return { ok: false, error: `Invalid stage path (${stagePath})` };
  }
  if (path.isAbsolute(rel)) {
    return { ok: false, error: `Stage path must be relative (${stagePath})` };
  }
  const candidate = path.resolve(packageDirectory, rel);
  const projectResolved = path.resolve(projectRoot);
  const relToProject = path.relative(projectResolved, candidate);
  if (relToProject.startsWith("..") || path.isAbsolute(relToProject)) {
    return {
      ok: false,
      error: `Stage path escapes project root (${stagePath})`,
    };
  }
  // Compare real locations: the file's, or for a new file its nearest existing folder's, against the project's
  // (resolved the same way, since the project folder itself may not exist yet). A symlinked folder pointing
  // outside the project cannot carry the write out.
  const relReal = path.relative(realpathOfNearest(projectResolved), realpathOfNearest(candidate));
  if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
    return {
      ok: false,
      error: `Stage path escapes project root (${stagePath})`,
    };
  }
  return { ok: true, absPath: candidate };
}

function pipelineFileHasInclude(raw: Record<string, unknown>): boolean {
  const include = raw.include;
  if (!Array.isArray(include) || include.length === 0) return false;
  return include.some((entry) => entry !== null && typeof entry === "object");
}

function pipelineHasExternalUses(pipeline: DraftPackage["pipeline"]): boolean {
  return pipeline.stages.some(
    (stage) => typeof stage.uses === "string" && stage.uses.trim().length > 0,
  );
}

function stripUsesWrapperSkill(
  stages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return stages.map((stage) => {
    if (typeof stage.uses !== "string" || stage.skill === undefined) return stage;
    const { skill: _skill, ...rest } = stage;
    return rest;
  });
}

/** Move uses-wrapper skill: onto the matching stage artifact body, then clear the wrapper. */
export function hoistUsesWrapperSkills(draft: DraftPackage): DraftPackage {
  const artifacts = draft.stages ? [...draft.stages] : [];
  const byPath = new Map(
    artifacts.map((artifact, index) => [
      normalizeStageRelPath(artifact.path),
      index,
    ]),
  );

  const stages = draft.pipeline.stages.map((stage) => {
    if (typeof stage.uses !== "string" || stage.skill === undefined) return stage;
    const skill =
      typeof stage.skill === "string" && stage.skill.trim()
        ? stage.skill.trim()
        : undefined;
    if (skill === undefined) {
      const { skill: _skill, ...rest } = stage;
      return rest;
    }
    const key = normalizeStageRelPath(stage.uses);
    const index = byPath.get(key);
    if (index !== undefined) {
      const current = artifacts[index]!;
      const bodySkill = current.body.skill;
      const bodyHasSkill =
        typeof bodySkill === "string" && bodySkill.trim().length > 0;
      if (!bodyHasSkill) {
        artifacts[index] = {
          ...current,
          body: { ...current.body, skill },
        };
      }
    }
    const { skill: _skill, ...rest } = stage;
    return rest;
  });

  return {
    ...draft,
    pipeline: { ...draft.pipeline, stages },
    ...(artifacts.length > 0 ? { stages: artifacts } : {}),
  };
}

function pipelineDocument(pipeline: DraftPackage["pipeline"]): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: pipeline.id,
    stages: stripUsesWrapperSkill(pipeline.stages),
  };
  if (pipeline.agent !== undefined) doc.agent = pipeline.agent;
  if (pipeline.model !== undefined) doc.model = pipeline.model;
  if (pipeline.schemas !== undefined) doc.schemas = pipeline.schemas;
  if (pipeline.requires !== undefined) doc.requires = pipeline.requires;
  if (pipeline.channels !== undefined) doc.channels = pipeline.channels;
  if (pipeline.memories !== undefined) doc.memories = pipeline.memories;
  return doc;
}

function resolveDirectory(projectRoot: string, directory: string): string | null {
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

/** Deepest a shared stage may sit above its package (`../../stages/x.yaml` is 2). */
const MAX_STAGE_PARENT_DEPTH = 16;

/** Why a pipeline id or stage path cannot be written as a file, or undefined when it can. */
function unsafeDraftPaths(draft: DraftPackage): string | undefined {
  const id = draft.pipeline.id;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    pathContainsNul(id) ||
    pipelineIdHasPathSeparator(id) ||
    id === "." ||
    id === ".."
  ) {
    return `pipeline id cannot be used as a file name (${String(id)})`;
  }
  for (const stage of draft.stages ?? []) {
    if (typeof stage.path !== "string") return "stage path must be a string";
    const rel = normalizeStageRelPath(stage.path);
    if (!rel || pathContainsNul(rel) || path.isAbsolute(rel) || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      return `Invalid stage path (${stage.path})`;
    }
    if (stageParentDepth(rel) > MAX_STAGE_PARENT_DEPTH) return `Stage path climbs too far (${stage.path})`;
  }
  return undefined;
}

/** How many directories a relative stage path climbs above its package, after normalizing. */
function stageParentDepth(rel: string): number {
  const segments = path.posix.normalize(rel).split("/");
  let depth = 0;
  while (segments[depth] === "..") depth += 1;
  return depth;
}

function assertInside(root: string, target: string): void {
  const rel = path.relative(root, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`draft path escapes its validation folder (${target})`);
  }
}

/** Stage files a fragment's entries point at with `uses:`, relative to the fragment. */
function fragmentStageUses(raw: unknown): string[] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
  const stages = (raw as Record<string, unknown>).stages;
  if (!Array.isArray(stages)) return [];
  return stages
    .map((entry) => (entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>).uses : undefined))
    .filter((uses): uses is string => typeof uses === "string" && uses.length > 0 && !pathContainsNul(uses));
}

function includeLocals(raw: unknown): string[] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
  const include = (raw as Record<string, unknown>).include;
  if (!Array.isArray(include)) return [];
  return include
    .map((entry) => (entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>).local : undefined))
    .filter((local): local is string => typeof local === "string" && local.length > 0 && !pathContainsNul(local));
}

/**
 * Copy the `include:` fragments a draft pipeline names from the real package into the temp copy, following nested
 * includes, so validation sees them. Only files inside the project are copied, only into the temp folder, and never
 * over a file the draft itself provides. A fragment that cannot be copied is left for validation to report.
 */
async function copyIncludeFragments(
  raw: unknown,
  realDir: string,
  tempDir: string,
  tempRoot: string,
  projectRealRoot: string,
  seen: Set<string> = new Set(),
): Promise<void> {
  const isFragment = seen.size > 0;
  const refs = [...includeLocals(raw), ...(isFragment ? fragmentStageUses(raw) : [])];
  for (const local of refs) {
    const rel = local.replace(/\\/g, "/");
    if (path.isAbsolute(rel) || path.posix.isAbsolute(rel)) continue;
    const src = path.resolve(realDir, rel);
    const dst = path.resolve(tempDir, rel);
    let srcReal: string;
    try {
      srcReal = realpathSync(src);
    } catch {
      continue;
    }
    const inProject = path.relative(projectRealRoot, srcReal);
    if (inProject.startsWith("..") || path.isAbsolute(inProject)) continue;
    const inTemp = path.relative(tempRoot, dst);
    if (inTemp === "" || inTemp.startsWith("..") || path.isAbsolute(inTemp)) continue;
    if (seen.has(srcReal)) continue;
    seen.add(srcReal);
    if (await fileExists(dst)) continue;
    let text: string;
    try {
      text = await readFile(srcReal, "utf8");
    } catch {
      continue;
    }
    await mkdir(path.dirname(dst), { recursive: true });
    await writeFile(dst, text, "utf8");
    let nested: unknown;
    try {
      nested = parseYaml(text);
    } catch {
      continue;
    }
    await copyIncludeFragments(nested, path.dirname(srcReal), path.dirname(dst), tempRoot, projectRealRoot, seen);
  }
}

/**
 * Write the draft into `tempRoot` for validation. The package sits deep enough below `tempRoot` that every
 * `../` stage path (a shared stage elsewhere in the project) still lands inside it, and every target is checked
 * before it is written. Returns the package directory to validate from.
 */
async function materializeDraft(
  draft: DraftPackage,
  tempRoot: string,
  pipelineFilename: string,
): Promise<string> {
  const migrated = hoistUsesWrapperSkills(draft);
  const depth = Math.max(
    0,
    ...(migrated.stages ?? []).map((stage) => stageParentDepth(normalizeStageRelPath(stage.path))),
    ...includeLocals(migrated.pipeline).map((local) => Math.min(stageParentDepth(local.replace(/\\/g, "/")), MAX_STAGE_PARENT_DEPTH)),
  );
  const dir = path.join(tempRoot, ...Array.from({ length: depth }, (_, index) => `p${index}`));
  await mkdir(dir, { recursive: true });
  const pipelinePath = path.resolve(dir, pipelineFilename);
  assertInside(tempRoot, pipelinePath);
  await writeFile(pipelinePath, stringifyTargetYaml(pipelineDocument(migrated.pipeline)), "utf8");

  for (const stage of migrated.stages ?? []) {
    const stagePath = path.resolve(dir, normalizeStageRelPath(stage.path));
    assertInside(tempRoot, stagePath);
    await mkdir(path.dirname(stagePath), { recursive: true });
    await writeFile(stagePath, stringifyTargetYaml(stage.body), "utf8");
  }

  if (draft.task) {
    const taskPath = path.resolve(dir, path.basename(draft.task.filename));
    assertInside(tempRoot, taskPath);
    await writeFile(taskPath, stringifyTargetYaml(draft.task.body), "utf8");
  }
  return dir;
}

function collectTaskFindings(
  cwd: string,
  draft: DraftPackage,
): ValidationFinding[] {
  if (!draft.task) return [];
  const outcome = parseTaskFile(draft.task.body, `task ${draft.task.filename}`);
  if (outcome.ok) return [];
  const absPath = path.resolve(cwd, path.basename(draft.task.filename));
  return findingsFromLoadIssues(cwd, absPath, outcome.issues);
}

export async function validateDraftPackage(
  draft: DraftPackage,
  options: ValidateDraftPackageOptions = {},
): Promise<ValidationResult> {
  if (!isPlainObject(draft) || !isPlainObject(draft.pipeline)) {
    return buildValidationResult(
      "pipeline",
      [
        {
          severity: "error",
          code: "pipeline.invalid_shape",
          path: "<draft>",
          message: "draft package must include a pipeline object",
          category: "pipeline",
        },
      ],
      options.strict ?? false,
    );
  }

  const cwd = options.cwd ?? process.cwd();
  const projectRoot = options.projectRoot ?? cwd;
  const strict = options.strict ?? false;
  const findings: ValidationFinding[] = [];

  const needsMaterialize =
    pipelineHasExternalUses(draft.pipeline) ||
    (draft.stages !== undefined && draft.stages.length > 0);

  if (options.validateBeside && !needsMaterialize) {
    const sidecar = path.join(
      options.validateBeside.packageDirectory,
      `.sf-validate-${process.pid}-${randomBytes(4).toString("hex")}.yaml`,
    );
    try {
      await writeFile(
        sidecar,
        options.validateBeside.renderedPipelineYaml,
        "utf8",
      );
      const relSidecar = path
        .relative(options.validateBeside.packageDirectory, sidecar)
        .replace(/\\/g, "/");
      const pipelineResult = await validatePipeline(relSidecar, {
        cwd: options.validateBeside.packageDirectory,
        projectRoot,
        validateStages: true,
        strict,
        ...(options.memories ? { memories: options.memories } : {}),
      });
      findings.push(...pipelineResult.findings);
    } finally {
      await rm(sidecar, { force: true });
    }
  } else if (needsMaterialize) {
    const unsafe = unsafeDraftPaths(draft);
    if (unsafe !== undefined) {
      return buildValidationResult(
        "pipeline",
        [{ severity: "error", code: "pipeline.invalid_path", path: "<draft>", message: unsafe, category: "pipeline" }],
        strict,
      );
    }
    const tempRoot = await mkdtemp(path.join(tmpdir(), "sf-draft-"));
    try {
      const pipelineFilename = `${draft.pipeline.id}.pipeline.yaml`;
      const packageDir = await materializeDraft(draft, tempRoot, pipelineFilename);
      if (options.validateBeside) {
        // A pipeline with uses: stages is checked from the temp copy; give it the include fragments it names.
        let projectRealRoot: string;
        try {
          projectRealRoot = realpathSync(projectRoot);
        } catch {
          projectRealRoot = path.resolve(projectRoot);
        }
        // The editor's pipeline object leaves out include:; the rendered file keeps it, so check that file.
        const rendered = options.validateBeside.renderedPipelineYaml;
        let renderedRaw: unknown;
        try {
          renderedRaw = parseYaml(rendered);
        } catch {
          renderedRaw = undefined;
        }
        if (includeLocals(renderedRaw).length > 0) {
          await writeFile(path.join(packageDir, pipelineFilename), rendered, "utf8");
        }
        await copyIncludeFragments(
          renderedRaw,
          options.validateBeside.packageDirectory,
          packageDir,
          tempRoot,
          projectRealRoot,
        );
      }
      await copyFunctionCatalog(projectRoot, tempRoot);
      const pipelineResult = await validatePipeline(pipelineFilename, {
        cwd: packageDir,
        projectRoot: tempRoot,
        validateStages: true,
        strict,
        ...(options.memories ? { memories: options.memories } : {}),
      });
      findings.push(...pipelineResult.findings);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  } else {
    const inline: InlinePipelineDefinition = {
      id: draft.pipeline.id,
      stages: draft.pipeline.stages,
      ...(draft.pipeline.agent !== undefined ? { agent: draft.pipeline.agent } : {}),
      ...(draft.pipeline.model !== undefined ? { model: draft.pipeline.model } : {}),
      ...(draft.pipeline.schemas !== undefined ? { schemas: draft.pipeline.schemas } : {}),
      ...(draft.pipeline.requires !== undefined
        ? { requires: draft.pipeline.requires }
        : {}),
      ...(draft.pipeline.channels !== undefined ? { channels: draft.pipeline.channels } : {}),
      ...(draft.pipeline.memories !== undefined ? { memories: draft.pipeline.memories } : {}),
    };
    const result = await loadPipelineValidated(inline, {
      cwd,
      projectRoot,
      validateStages: true,
      ...(options.memories ? { memories: options.memories } : {}),
    });
    findings.push(...result.findings);
  }

  findings.push(...collectTaskFindings(cwd, draft));
  return buildValidationResult("pipeline", findings, strict);
}

function buildPipelineListing(
  projectRoot: string,
  relPath: string,
  loaded: {
    pipeline: { id: string };
    stages: Array<{ id: string; gate_kinds?: StageGateKind[] }>;
    stageSources?: Record<
      string,
      { kind: "inline" } | { kind: "file"; path: string }
    >;
  },
): PipelineListing {
  return {
    path: relPath,
    id: loaded.pipeline.id,
    stages: loaded.stages.map((stage) => {
      const source = loaded.stageSources?.[stage.id];
      const listing = {
        id: stage.id,
        ...(stage.gate_kinds !== undefined ? { gate_kinds: stage.gate_kinds } : {}),
      };
      if (source?.kind === "inline") {
        return { ...listing, inline: true };
      }
      if (source?.kind === "file") {
        return {
          ...listing,
          uses_path: path.relative(projectRoot, source.path).replace(/\\/g, "/"),
        };
      }
      return listing;
    }),
  };
}

function listingFromDraft(
  pipelineRelPath: string,
  draft: DraftPackage,
  stagePaths: string[],
): PipelineListing {
  return {
    path: pipelineRelPath,
    id: draft.pipeline.id,
    stages: draft.pipeline.stages.map((stage, index) => {
      const id = typeof stage.id === "string" ? stage.id : `stage-${index}`;
      if (typeof stage.uses === "string" && stage.uses.trim()) {
        const match = stagePaths.find((p) => p.endsWith(normalizeStageRelPath(stage.uses as string)));
        return {
          id,
          ...(match !== undefined ? { uses_path: match } : {}),
        };
      }
      return { id, inline: true };
    }),
  };
}

type ResolvedDraftWrite = {
  packageDirectory: string;
  draft: DraftPackage;
  pipelineFilename: string;
  pipelineAbsPath: string;
  pipelineRelPath: string;
};

function resolveDraftWriteTarget(
  projectRoot: string,
  input: OverwriteDraftPackageInput,
): { ok: true; value: ResolvedDraftWrite } | { ok: false; status: 400; error: string } {
  if (typeof input.directory !== "string" || !input.directory.trim()) {
    return { ok: false, status: 400, error: "directory is required" };
  }
  const directory = input.directory.trim().replace(/\\/g, "/");
  if (directory.endsWith(".yaml") || directory.endsWith(".yml")) {
    return {
      ok: false,
      status: 400,
      error: "directory must be a catalog folder, not a pipeline file path",
    };
  }

  const packageDirectory = resolveDirectory(projectRoot, directory);
  if (!packageDirectory) {
    return {
      ok: false,
      status: 400,
      error: "directory must be inside the project root",
    };
  }

  const rawDraft = input.draft;
  if (!isPlainObject(rawDraft?.pipeline) || typeof rawDraft.pipeline.id !== "string") {
    return { ok: false, status: 400, error: "draft.pipeline.id is required" };
  }
  if (pipelineIdHasPathSeparator(rawDraft.pipeline.id)) {
    return {
      ok: false,
      status: 400,
      error: "draft.pipeline.id must not contain path separators",
    };
  }

  const normalized = normalizeDraftCatalogFilenames(
    rawDraft,
    input.pipelineFilename?.trim(),
  );
  const draft = hoistUsesWrapperSkills(normalized.draft);
  const pipelineFilename = normalized.pipelineFilename;
  const pipelineAbsPath = path.join(packageDirectory, path.basename(pipelineFilename));
  const pipelineRelPath = path
    .relative(projectRoot, pipelineAbsPath)
    .replace(/\\/g, "/");
  if (escapesConfinedRoot(projectRoot, pipelineAbsPath)) {
    return { ok: false, status: 400, error: "directory must be inside the project root" };
  }

  return {
    ok: true,
    value: {
      packageDirectory,
      draft,
      pipelineFilename,
      pipelineAbsPath,
      pipelineRelPath,
    },
  };
}

async function gateDraftWrite(
  projectRoot: string,
  draft: DraftPackage,
  allowInvalid: boolean | undefined,
  target: ResolvedDraftWrite | undefined,
  memories: MemoryStorePort | undefined,
): Promise<DraftPackageWriteResult | null> {
  if (allowInvalid) return null;
  let validateOptions: ValidateDraftPackageOptions = {
    cwd: projectRoot,
    projectRoot,
    strict: true,
    ...(memories ? { memories } : {}),
  };
  if (target && (await fileExists(target.pipelineAbsPath))) {
    await mkdir(target.packageDirectory, { recursive: true });
    const resolved = await resolveDraftWriteFiles(projectRoot, target);
    if (resolved.ok) {
      const pipelineFile = resolved.files.find((file) => file.kind === "pipeline");
      if (pipelineFile) {
        validateOptions = {
          ...validateOptions,
          validateBeside: {
            packageDirectory: target.packageDirectory,
            renderedPipelineYaml: pipelineFile.content,
          },
        };
      }
    }
  }
  const validation = await validateDraftPackage(draft, validateOptions);
  if (validation.ok) return null;
  const errorFinding = validation.findings.find(
    (finding) => finding.severity === "error",
  );
  return {
    ok: false,
    status: 422,
    error: errorFinding?.message ?? "Package validation failed",
    findings: validation.findings,
  };
}

type DraftWriteFile = {
  kind: "pipeline" | "stage" | "task";
  absPath: string;
  relPath: string;
  content: string;
};

async function resolveDraftWriteFiles(
  projectRoot: string,
  target: ResolvedDraftWrite,
): Promise<{ ok: true; files: DraftWriteFile[] } | { ok: false; status: 400 | 403; error: string }> {
  const { packageDirectory, draft, pipelineAbsPath, pipelineRelPath } = target;
  const toRel = (abs: string) => path.relative(projectRoot, abs).replace(/\\/g, "/");
  const files: DraftWriteFile[] = [
    {
      kind: "pipeline",
      absPath: pipelineAbsPath,
      relPath: pipelineRelPath,
      content: renderCatalogYaml(
        await readExisting(pipelineAbsPath),
        pipelineDocument(draft.pipeline),
        { keepUnknownTopLevel: true },
      ),
    },
  ];

  for (const stage of draft.stages ?? []) {
    const resolvedStage = await resolveStageWritePath(
      projectRoot,
      packageDirectory,
      stage.path,
    );
    if (!resolvedStage.ok) {
      return { ok: false, status: 400, error: resolvedStage.error };
    }
    files.push({
      kind: "stage",
      absPath: resolvedStage.absPath,
      relPath: toRel(resolvedStage.absPath),
      content: renderCatalogYaml(await readExisting(resolvedStage.absPath), stage.body, {
        keepUnknownTopLevel: false,
      }),
    });
  }

  if (draft.task) {
    // A task loaded from elsewhere in the project goes back to where it was loaded (that is the file its base hash
    // describes). Otherwise it lives in the package.
    const loadedFrom =
      typeof draft.task.path === "string" && draft.task.path.trim() && !pathContainsNul(draft.task.path)
        ? resolveProjectRelativePath(projectRoot, draft.task.path.trim().replace(/\\/g, "/"))
        : null;
    const taskAbs =
      loadedFrom !== null && path.basename(loadedFrom) === path.basename(draft.task.filename)
        ? loadedFrom
        : path.join(packageDirectory, path.basename(draft.task.filename));
    files.push({
      kind: "task",
      absPath: taskAbs,
      relPath: toRel(taskAbs),
      content: renderCatalogYaml(await readExisting(taskAbs), draft.task.body, {
        keepUnknownTopLevel: false,
      }),
    });
  }

  const outside = files.find((file) => escapesConfinedRoot(projectRoot, file.absPath));
  if (outside) return { ok: false, status: 400, error: `File path escapes project root (${outside.relPath})` };
  if (files.some((file) => !callerMayWriteCatalogPath(file.absPath))) {
    return { ok: false, status: 403, error: HOST_CONFIG_FILE_REFUSAL };
  }

  return { ok: true, files };
}

async function fileContentHash(absPath: string): Promise<string | null> {
  try {
    return contentHash(await readFile(absPath));
  } catch {
    return null;
  }
}

async function hashesForFiles(files: readonly DraftWriteFile[]): Promise<DraftFileHashes> {
  const out: Record<string, string> = {};
  for (const file of files) {
    const hash = await fileContentHash(file.absPath);
    if (hash !== null) out[file.relPath] = hash;
  }
  return { files: out };
}

async function refuseIfFilesChanged(
  files: readonly DraftWriteFile[],
  baseHashes: DraftFileHashes | undefined,
): Promise<Extract<DraftPackageWriteResult, { ok: false }> | null> {
  if (!baseHashes) return null;
  let stale = false;
  for (const file of files) {
    const existing = await readExisting(file.absPath);
    if (existing !== null && baseHashes.files[file.relPath] === undefined) {
      stale = true;
      continue;
    }
    const expected = baseHashes.files[file.relPath];
    if (expected === undefined) continue;
    const current = await fileContentHash(file.absPath);
    if (current !== expected) stale = true;
  }
  if (!stale) return null;
  return {
    ok: false,
    status: 409,
    code: "FILE_CHANGED",
    error: DRAFT_FILE_CHANGED_MESSAGE,
    fileHashes: await hashesForFiles(files),
  };
}

async function writeDraftPackageFiles(
  projectRoot: string,
  target: ResolvedDraftWrite,
  allowInvalid: boolean | undefined,
  baseHashes?: DraftFileHashes,
): Promise<DraftPackageWriteResult> {
  const { packageDirectory, draft, pipelineRelPath } = target;
  const resolved = await resolveDraftWriteFiles(projectRoot, target);
  if (!resolved.ok) return resolved;

  const conflict = await refuseIfFilesChanged(resolved.files, baseHashes);
  if (conflict) return conflict;

  const hashSnapshot = async () => hashesForFiles(resolved.files);

  try {
    await withPackageDirLock(packageDirectory, async () => {
      const restale = await refuseIfFilesChanged(resolved.files, baseHashes);
      if (restale) throw restale;
      await commitPackageFiles(
        resolved.files.map((file) => ({
          absPath: file.absPath,
          content: file.content,
        })),
      );
    });

    const stagePaths = resolved.files
      .filter((file) => file.kind === "stage")
      .map((file) => file.relPath);
    const taskPath = resolved.files.find((file) => file.kind === "task")?.relPath;

    const loadOutcome = await loadPipelineOutcome(pipelineRelPath, {
      cwd: projectRoot,
    });
    const pipeline = loadOutcome.ok
      ? buildPipelineListing(projectRoot, pipelineRelPath, loadOutcome.value)
      : listingFromDraft(pipelineRelPath, draft, stagePaths);

    if (!loadOutcome.ok && !allowInvalid) {
      return {
        ok: false,
        status: 500,
        error: loadOutcome.issues[0]?.message ?? "Failed to load written pipeline",
        fileHashes: await hashSnapshot(),
      };
    }

    const taskId = draft.task ? taskIdFromDraftTask(draft.task) : null;
    await reconcileWorkshopCatalogPackageDir(
      packageDirectory,
      draft.pipeline.id,
      taskId,
      {
        pipelineBasename: path.basename(target.pipelineAbsPath),
        taskBasename: draft.task ? path.basename(draft.task.filename) : null,
      },
    );

    return {
      ok: true,
      pipeline,
      pipelinePath: pipelineRelPath,
      stagePaths,
      ...(taskPath !== undefined ? { taskPath } : {}),
      fileHashes: await hashSnapshot(),
    };
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "ok" in err &&
      (err as { ok?: unknown }).ok === false
    ) {
      return err as Extract<DraftPackageWriteResult, { ok: false }>;
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 500,
      error: message,
      fileHashes: await hashSnapshot(),
    };
  }
}

async function prepareDraftPackageDirectory(
  target: ResolvedDraftWrite,
): Promise<void> {
  const taskId = target.draft.task
    ? taskIdFromDraftTask(target.draft.task)
    : null;
  await reconcileWorkshopCatalogPackageDir(
    target.packageDirectory,
    target.draft.pipeline.id,
    taskId,
    {
      pipelineBasename: path.basename(target.pipelineAbsPath),
      taskBasename: target.draft.task
        ? path.basename(
            path.join(
              target.packageDirectory,
              path.basename(target.draft.task.filename),
            ),
          )
        : null,
    },
  );
}

/** Host services a draft write checks against. */
export type DraftWriteOptions = {
  /** Where the pipeline's memories are looked up. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
};

export async function overwriteDraftPackage(
  projectRoot: string,
  input: OverwriteDraftPackageInput,
  options: DraftWriteOptions = {},
): Promise<OverwriteDraftPackageResult> {
  const resolved = resolveDraftWriteTarget(projectRoot, input);
  if (!resolved.ok) return resolved;

  await prepareDraftPackageDirectory(resolved.value);

  if (!(await fileExists(resolved.value.pipelineAbsPath))) {
    return {
      ok: false,
      status: 404,
      error: `Pipeline does not exist (${resolved.value.pipelineRelPath})`,
    };
  }

  const blocked = await gateDraftWrite(
    projectRoot,
    resolved.value.draft,
    input.allowInvalid,
    resolved.value,
    options.memories,
  );
  if (blocked) return blocked;

  return writeDraftPackageFiles(
    projectRoot,
    resolved.value,
    input.allowInvalid,
    input.baseHashes,
  );
}

export async function createDraftPackage(
  projectRoot: string,
  input: CreateDraftPackageInput,
  options: DraftWriteOptions = {},
): Promise<CreateDraftPackageResult> {
  const resolved = resolveDraftWriteTarget(projectRoot, input);
  if (!resolved.ok) return resolved;

  await prepareDraftPackageDirectory(resolved.value);

  if (await fileExists(resolved.value.pipelineAbsPath)) {
    return {
      ok: false,
      status: 409,
      error: nameInUse("Pipeline", resolved.value.draft.pipeline.id),
    };
  }

  const blocked = await gateDraftWrite(
    projectRoot,
    resolved.value.draft,
    input.allowInvalid,
    resolved.value,
    options.memories,
  );
  if (blocked) return blocked;

  return writeDraftPackageFiles(
    projectRoot,
    resolved.value,
    input.allowInvalid,
    input.baseHashes,
  );
}

export type DraftPlanMode = "create" | "overwrite";

export type DraftPlanFile = {
  path: string;
  kind: "pipeline" | "stage" | "task";
  action: "new" | "overwrite" | "unchanged";
  added: number;
  removed: number;
};

export type DraftPlanResult = {
  pipelinePath: string;
  directory: string;
  files: DraftPlanFile[];
  pipelineIdTaken: boolean;
};

export type PlanDraftPackageOptions = {
  mode?: DraftPlanMode;
  catalogPipelines?: ReadonlyArray<{ id: string; path: string }>;
};

function splitLines(text: string): string[] {
  if (!text) return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

export function countLineChanges(
  before: string,
  after: string,
): { added: number; removed: number } {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  let prev = new Uint32Array(midB.length + 1);
  let curr = new Uint32Array(midB.length + 1);
  for (const lineA of midA) {
    for (let j = 1; j <= midB.length; j += 1) {
      curr[j] =
        lineA === midB[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    [prev, curr] = [curr, prev];
  }
  const common = prev[midB.length]!;
  return { added: midB.length - common, removed: midA.length - common };
}

async function readExisting(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export async function planDraftPackage(
  projectRoot: string,
  input: CreateDraftPackageInput,
  options: PlanDraftPackageOptions = {},
): Promise<({ ok: true } & DraftPlanResult) | { ok: false; status: 400 | 403; error: string }> {
  const resolved = resolveDraftWriteTarget(projectRoot, input);
  if (!resolved.ok) return resolved;
  const writeFiles = await resolveDraftWriteFiles(projectRoot, resolved.value);
  if (!writeFiles.ok) return writeFiles;

  const files: DraftPlanFile[] = [];
  for (const file of writeFiles.files) {
    const existing = await readExisting(file.absPath);
    if (existing === null) {
      files.push({
        path: file.relPath,
        kind: file.kind,
        action: "new",
        added: splitLines(file.content).length,
        removed: 0,
      });
    } else if (existing === file.content) {
      files.push({
        path: file.relPath,
        kind: file.kind,
        action: "unchanged",
        added: 0,
        removed: 0,
      });
    } else {
      files.push({
        path: file.relPath,
        kind: file.kind,
        action: "overwrite",
        ...countLineChanges(existing, file.content),
      });
    }
  }

  const { pipelineRelPath, packageDirectory, draft } = resolved.value;
  const pipelineIdTaken =
    (options.mode ?? "create") === "create" &&
    (options.catalogPipelines ?? []).some(
      (listing) =>
        listing.id === draft.pipeline.id &&
        listing.path.replace(/\\/g, "/") !== pipelineRelPath,
    );

  return {
    ok: true,
    pipelinePath: pipelineRelPath,
    directory:
      path.relative(projectRoot, packageDirectory).replace(/\\/g, "/") || ".",
    files,
    pipelineIdTaken,
  };
}

export function parsePlanDraftPackageBody(
  body: unknown,
):
  | (CreateDraftPackageInput & { mode: DraftPlanMode })
  | { ok: false; status: 400; error: string } {
  const parsed = parseCreateDraftPackageBody(body);
  if ("ok" in parsed) return parsed;
  const mode = isPlainObject(body) ? body.mode : undefined;
  if (mode !== undefined && mode !== "create" && mode !== "overwrite") {
    return { ok: false, status: 400, error: 'mode must be "create" or "overwrite"' };
  }
  return { ...parsed, mode: mode ?? "create" };
}

export function parseDraftPackageBody(
  body: unknown,
): DraftPackage | { ok: false; status: 400; error: string } {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "JSON object body required" };
  }
  const draftValue = isPlainObject(body.draft) ? body.draft : body;
  if (!isPlainObject(draftValue.pipeline)) {
    return { ok: false, status: 400, error: "draft.pipeline is required" };
  }
  if (typeof draftValue.pipeline.id !== "string" || !draftValue.pipeline.id.trim()) {
    return { ok: false, status: 400, error: "draft.pipeline.id is required" };
  }
  if (!Array.isArray(draftValue.pipeline.stages)) {
    return { ok: false, status: 400, error: "draft.pipeline.stages must be an array" };
  }
  return draftValue as DraftPackage;
}

export function parseCreateDraftPackageBody(
  body: unknown,
): CreateDraftPackageInput | { ok: false; status: 400; error: string } {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "JSON object body required" };
  }
  const draftParsed = parseDraftPackageBody(body);
  if ("ok" in draftParsed) return draftParsed;
  if (typeof body.directory !== "string" || !body.directory.trim()) {
    return { ok: false, status: 400, error: "directory is required" };
  }
  let baseHashes: DraftFileHashes | undefined;
  if (body.baseHashes !== undefined) {
    const parsedHashes = parseDraftFileHashes(body.baseHashes);
    if ("ok" in parsedHashes) return parsedHashes;
    baseHashes = parsedHashes;
  }
  return {
    directory: body.directory.trim(),
    draft: draftParsed,
    ...(typeof body.pipelineFilename === "string"
      ? { pipelineFilename: body.pipelineFilename }
      : {}),
    ...(body.allowInvalid === true ? { allowInvalid: true } : {}),
    ...(baseHashes !== undefined ? { baseHashes } : {}),
  };
}

export function parseOverwriteDraftPackageBody(
  body: unknown,
): OverwriteDraftPackageInput | { ok: false; status: 400; error: string } {
  const parsed = parseCreateDraftPackageBody(body);
  if ("ok" in parsed) return parsed;
  if (!isPlainObject(body) || body.baseHashes === undefined) return parsed;
  const baseHashes = parseDraftFileHashes(body.baseHashes);
  if ("ok" in baseHashes) return baseHashes;
  return { ...parsed, baseHashes };
}

function parseDraftFileHashes(
  value: unknown,
): DraftFileHashes | { ok: false; status: 400; error: string } {
  if (!isPlainObject(value) || !isPlainObject(value.files)) {
    return { ok: false, status: 400, error: "baseHashes.files must be an object" };
  }
  const files: Record<string, string> = {};
  for (const [key, hash] of Object.entries(value.files)) {
    if (typeof hash !== "string" || hash.length === 0) {
      return { ok: false, status: 400, error: "baseHashes.files values must be hashes" };
    }
    files[key.replace(/\\/g, "/")] = hash;
  }
  return { files };
}

export type OpenDraftPackageInput = {
  path: string;
  taskPath?: string;
};

export function parseOpenDraftPackageBody(
  body: unknown,
): OpenDraftPackageInput | { ok: false; status: 400; error: string } {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "JSON object body required" };
  }
  if (typeof body.path !== "string" || !body.path.trim()) {
    return { ok: false, status: 400, error: "path is required" };
  }
  const pathValue = body.path.trim().replace(/\\/g, "/");
  const taskRaw =
    typeof body.task === "string"
      ? body.task
      : typeof body.taskPath === "string"
        ? body.taskPath
        : undefined;
  return {
    path: pathValue,
    ...(taskRaw?.trim() ? { taskPath: taskRaw.trim().replace(/\\/g, "/") } : {}),
  };
}

function resolveProjectRelativePath(
  projectRoot: string,
  relPath: string,
): string | null {
  const abs = path.resolve(projectRoot, relPath);
  const rel = path.relative(projectRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel) || escapesConfinedRoot(projectRoot, abs)) {
    return null;
  }
  return abs;
}

/** Load a catalog task file into a draft task artifact (attach without reloading the pipeline). */
export async function loadTaskArtifact(
  projectRoot: string,
  taskRelPath: string,
): Promise<LoadTaskArtifactResult> {
  if (typeof taskRelPath !== "string" || !taskRelPath.trim()) {
    return { ok: false, status: 400, error: "task path is required" };
  }
  const taskRel = taskRelPath.trim().replace(/\\/g, "/");
  const taskAbs = resolveProjectRelativePath(projectRoot, taskRel);
  if (!taskAbs) {
    return {
      ok: false,
      status: 400,
      error: "task path must be inside the project root",
    };
  }
  if (!(await fileExists(taskAbs))) {
    return {
      ok: false,
      status: 404,
      error: `Task does not exist (${taskRel})`,
    };
  }
  try {
    const body = await readYamlObject(taskAbs);
    return {
      ok: true,
      task: {
        filename: path.basename(taskAbs),
        body,
        path: path.relative(projectRoot, taskAbs).replace(/\\/g, "/"),
      },
      taskPath: path.relative(projectRoot, taskAbs).replace(/\\/g, "/"),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 400, error: `Failed to read task: ${message}` };
  }
}

export type AttachTaskBody = {
  taskPath: string;
};

export function parseAttachTaskBody(
  body: unknown,
): AttachTaskBody | { ok: false; status: 400; error: string } {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "JSON object body required" };
  }
  const taskRaw =
    typeof body.task === "string"
      ? body.task
      : typeof body.taskPath === "string"
        ? body.taskPath
        : undefined;
  if (!taskRaw?.trim()) {
    return { ok: false, status: 400, error: "task path is required" };
  }
  return { taskPath: taskRaw.trim().replace(/\\/g, "/") };
}

export async function loadDraftPackage(
  projectRoot: string,
  pipelineRelPath: string,
  options: LoadDraftPackageOptions = {},
): Promise<LoadDraftPackageResult> {
  if (typeof pipelineRelPath !== "string" || !pipelineRelPath.trim()) {
    return { ok: false, status: 400, error: "path is required" };
  }
  const normalizedRel = pipelineRelPath.trim().replace(/\\/g, "/");
  const pipelineAbs = resolveProjectRelativePath(projectRoot, normalizedRel);
  if (!pipelineAbs) {
    return {
      ok: false,
      status: 400,
      error: "path must be inside the project root",
    };
  }
  if (!(await fileExists(pipelineAbs))) {
    return {
      ok: false,
      status: 404,
      error: `Pipeline does not exist (${normalizedRel})`,
    };
  }

  let raw: Record<string, unknown>;
  try {
    raw = await readYamlObject(pipelineAbs);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 400, error: `Failed to read pipeline: ${message}` };
  }

  if (typeof raw.id !== "string" || !raw.id.trim()) {
    return { ok: false, status: 400, error: "pipeline id is required" };
  }
  if (!Array.isArray(raw.stages)) {
    return { ok: false, status: 400, error: "pipeline stages must be an array" };
  }

  const packageDirectory = path.dirname(pipelineAbs);
  const pipelineFilename = path.basename(pipelineAbs);
  const directory = path
    .relative(projectRoot, packageDirectory)
    .replace(/\\/g, "/") || ".";
  const pipelinePath = path
    .relative(projectRoot, pipelineAbs)
    .replace(/\\/g, "/");
  const fileHashes: Record<string, string> = {
    [pipelinePath]: contentHash(await readFile(pipelineAbs)),
  };

  const pipelineStages = raw.stages.filter(isPlainObject) as Array<
    Record<string, unknown>
  >;
  const stageArtifacts: DraftStageArtifact[] = [];
  const seenUses = new Set<string>();

  for (const stage of pipelineStages) {
    if (typeof stage.uses !== "string" || !stage.uses.trim()) continue;
    const uses = stage.uses.trim().replace(/\\/g, "/");
    const key = normalizeStageRelPath(uses);
    if (seenUses.has(key)) continue;
    seenUses.add(key);

    const stageAbs = path.resolve(packageDirectory, uses);
    const stageRelToRoot = path.relative(projectRoot, stageAbs);
    if (stageRelToRoot.startsWith("..") || path.isAbsolute(stageRelToRoot) || escapesConfinedRoot(projectRoot, stageAbs)) {
      return {
        ok: false,
        status: 400,
        error: `Stage path escapes project root (${uses})`,
      };
    }
    if (!(await fileExists(stageAbs))) {
      return {
        ok: false,
        status: 404,
        error: `Stage file does not exist (${path
          .relative(projectRoot, stageAbs)
          .replace(/\\/g, "/")})`,
      };
    }
    try {
      const body = await readYamlObject(stageAbs);
      const stageRel = path.relative(projectRoot, stageAbs).replace(/\\/g, "/");
      fileHashes[stageRel] = contentHash(await readFile(stageAbs));
      stageArtifacts.push({ path: uses, body });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 400,
        error: `Failed to read stage ${uses}: ${message}`,
      };
    }
  }

  const draft: DraftPackage = {
    pipeline: {
      id: raw.id,
      stages: pipelineStages,
      ...(raw.agent !== undefined ? { agent: raw.agent } : {}),
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.schemas !== undefined ? { schemas: raw.schemas } : {}),
      ...(raw.requires !== undefined ? { requires: raw.requires } : {}),
      ...(raw.channels !== undefined ? { channels: raw.channels } : {}),
      ...(raw.memories !== undefined ? { memories: raw.memories } : {}),
    },
    ...(stageArtifacts.length > 0 ? { stages: stageArtifacts } : {}),
  };

  let attachedTaskPath: string | undefined;
  if (options.taskPath?.trim()) {
    const loaded = await loadTaskArtifact(projectRoot, options.taskPath);
    if (!loaded.ok) {
      return {
        ok: false,
        status: loaded.status,
        error: loaded.error,
      };
    }
    draft.task = loaded.task;
    attachedTaskPath = loaded.taskPath;
    fileHashes[attachedTaskPath] = contentHash(
      await readFile(path.resolve(projectRoot, attachedTaskPath)),
    );
  }

  const migrated = hoistUsesWrapperSkills(draft);

  return {
    ok: true,
    draft: migrated,
    destination: { directory, pipelineFilename },
    pipelinePath,
    ...(attachedTaskPath !== undefined ? { taskPath: attachedTaskPath } : {}),
    fileHashes: { files: fileHashes },
    hasInclude: pipelineFileHasInclude(raw),
  };
}

/** An empty or new folder named after the pipeline, so nothing already there is written over. */
export async function freePackageDirectory(projectRoot: string, id: string): Promise<string> {
  const parent = path.resolve(projectRoot) === path.resolve(workspaceCatalogPath()) ? "" : "workshop/";
  const used = async (directory: string) => (await readdir(path.resolve(projectRoot, directory)).catch(() => [])).length > 0;
  let candidate = `${parent}${id}`;
  for (let n = 2; await used(candidate); n += 1) candidate = `${parent}${id}-${n}`;
  return candidate;
}
