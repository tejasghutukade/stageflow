import { getRequestOwner } from "../owner/context.js";
import { hostPlacesFiles, placeDraftPackage, placed, placeStage, placeTask } from "../config/hostPlacement.js";
import path from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { runEffect } from "../effect/runEffect.js";
import {
  CatalogPathError,
  catalogPathErrorBody,
} from "../config/catalogRelativePath.js";
import { createStage, parseCreateStageBody } from "../config/createStage.js";
import { createTask, parseCreateTaskBody } from "../config/createTask.js";
import type { DraftFileHashes } from "../config/draftPackage.js";
import type { CatalogRoot } from "../config/resolveCatalogRoots.js";
import { parseUpdateTaskBody, updateTask } from "../config/updateTask.js";
import { catalogFileErrorStatus, writeCatalogFile } from "../config/catalogFile.js";
import {
  readPipelineFlatSchema,
  writePipelineFlatSchema,
  writeStageFlatSchema,
  writeTaskFlatSchema,
} from "../toolkit/catalogToolModes.js";
import { loadDraftPackage, publishDraftPackageFacade, validateDraftPackage, type DraftPackage } from "./pipelineAuthorSupport.js";
import {
  buildCreatePipelineDraft,
  buildCreateStageDraft,
  buildCreateTaskDraft,
  buildEditPipelineDraft,
  buildEditStageDraft,
  buildEditTaskDraft,
} from "../operatorAgent/profiles/workshopAuthorTools.js";
import { runReadPipelineDag } from "./validateMcpKinds.js";
import { memoryStoreOption, type McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";
import {
  catching,
  pipelineConsoleUrl,
  projectFields,
  resolveReadRoot,
  resolveWriteTarget,
} from "./writeTarget.js";

type Built = { ok: true; nextDraft: DraftPackage } | { ok: false; error: string };

const record = z.record(z.string(), z.unknown());

const STANDALONE_TASK_BODY_KEYS = [
  "goal",
  "context",
  "constraints",
  "checkout",
  "repository",
  "ref",
  "run_branch_template",
  "git_identity",
  "input",
] as const;

type WriteTaskValue = z.infer<typeof writeTaskFlatSchema>;

function unrecognizedStandaloneTaskKey(
  bag: Record<string, unknown> | undefined,
  label: "body" | "patch",
): string | undefined {
  if (bag === undefined) return undefined;
  for (const key of Object.keys(bag)) {
    if (!(STANDALONE_TASK_BODY_KEYS as readonly string[]).includes(key)) {
      return `Unrecognized key in ${label}: ${key}`;
    }
  }
  return undefined;
}

function standaloneCreateTaskBody(value: WriteTaskValue): Record<string, unknown> | { error: string } {
  if (value.patch !== undefined) {
    return { error: "patch is not used for standalone task create; use body" };
  }
  const bodyErr = unrecognizedStandaloneTaskKey(value.body, "body");
  if (bodyErr) return { error: bodyErr };
  const body: Record<string, unknown> = {
    directory: value.directory,
    id: value.id!,
    goal: value.goal!,
  };
  for (const key of ["context", "constraints", "checkout", "repository", "ref"] as const) {
    if (value[key] !== undefined) body[key] = value[key];
  }
  if (value.body) {
    for (const key of STANDALONE_TASK_BODY_KEYS) {
      if (Object.hasOwn(value.body, key)) body[key] = value.body[key];
    }
  }
  return body;
}

function standaloneUpdateTaskBody(value: WriteTaskValue): Record<string, unknown> | { error: string } {
  const bodyErr = unrecognizedStandaloneTaskKey(value.body, "body");
  if (bodyErr) return { error: bodyErr };
  const patchErr = unrecognizedStandaloneTaskKey(value.patch, "patch");
  if (patchErr) return { error: patchErr };
  const out: Record<string, unknown> = { goal: value.goal! };
  for (const key of ["context", "constraints", "checkout", "repository", "ref"] as const) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  if (value.body) {
    for (const key of STANDALONE_TASK_BODY_KEYS) {
      if (Object.hasOwn(value.body, key)) out[key] = value.body[key];
    }
  }
  if (value.patch) {
    for (const key of STANDALONE_TASK_BODY_KEYS) {
      if (Object.hasOwn(value.patch, key)) out[key] = value.patch[key];
    }
  }
  return out;
}

function isStandaloneStageCreate(value: { mode: string; pipeline_directory?: string; path?: string }): boolean {
  return value.pipeline_directory !== undefined || (value.mode === "create" && value.path === undefined);
}

function authorDep<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof CatalogPathError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

const guarded =
  (handler: (args: unknown) => Promise<ReturnType<typeof textResult>>) =>
  (args: unknown) =>
    catching(() => handler(args));

/**
 * Author pipelines and tasks straight on disk. Each mutation loads the package,
 * applies the same builder the Workshop uses, and writes it back through the
 * Workshop's publish path (validate first, nothing written when invalid).
 */
export function registerPipelineAuthorTools(server: McpServer, deps: McpToolDeps): void {

  function catalogWrite<T>(root: string, run: () => Promise<T>): Promise<T> {
    return deps.catalogDefinitions ? deps.catalogDefinitions.write(getRequestOwner(), root, run) : run();
  }

  async function mutate(
    relPath: string,
    mode: "create" | "overwrite",
    build: (draft: DraftPackage) => Built,
    options: { taskPath?: string; allowInvalid?: boolean; projectRoot?: string } = {},
  ) {
    const target = await authorDep(() => resolveWriteTarget(deps, options.projectRoot));
    const projectRoot = target.path;
    let draft: DraftPackage = { pipeline: { id: "", stages: [] } };
    let baseHashes: DraftFileHashes | undefined;
    if (deps.catalogDefinitions?.enabled) {
      await authorDep(() => deps.catalogDefinitions!.sync(getRequestOwner(), projectRoot));
    }
    if (mode === "overwrite") {
      const loaded = await authorDep(() =>
        loadDraftPackage(projectRoot, relPath, options.taskPath ? { taskPath: options.taskPath } : {}),
      );
      if (!loaded.ok) return textResult({ error: loaded.error, status: loaded.status }, true);
      draft = loaded.draft;
      baseHashes = loaded.fileHashes;
    }
    const built = build(draft);
    if (!built.ok) return textResult({ error: built.error }, true);
    const directory = path.posix.dirname(relPath.replace(/\\/g, "/")) || ".";
    const published = await authorDep(() =>
      catalogWrite(projectRoot, () => publishDraftPackageFacade(
        projectRoot,
        {
          directory,
          draft: built.nextDraft,
          pipelineFilename: path.posix.basename(relPath),
          ...(options.allowInvalid ? { allowInvalid: true } : {}),
          ...(baseHashes !== undefined ? { baseHashes } : {}),
        },
        mode,
        memoryStoreOption(deps),
      )),
    );
    if (!published.ok) {
      return textResult(
        {
          error: published.error,
          status: published.status,
          ...(published.code ? { code: published.code } : {}),
          ...(published.fileHashes ? { fileHashes: published.fileHashes } : {}),
        },
        true,
      );
    }
    const pipelineId = built.nextDraft.pipeline.id;
    return textResult({
      pipelinePath: published.pipelinePath,
      stagePaths: published.stagePaths,
      taskPath: published.taskPath ?? null,
      fileHashes: published.fileHashes,
      ...projectFields(target),
      ...(typeof pipelineId === "string" && pipelineId !== ""
        ? { console_url: pipelineConsoleUrl(deps, pipelineId, target.project_root) }
        : {}),
    });
  }

  server.registerTool(
    "read_pipeline",
    {
      description:
        "Read a pipeline package (view package) or its stage DAG (view dag).",
      inputSchema: readPipelineFlatSchema,
    },
    guarded(async (args: unknown) => {
      const parsed = readPipelineFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
          true,
        );
      }
      const { path: relPath, view, task_path, project_root } = parsed.data;
      if (view === "dag") {
        return runReadPipelineDag(deps, relPath, project_root);
      }
      const readRoot = await authorDep(() => resolveReadRoot(deps, project_root));
      const loaded = await authorDep(() => loadDraftPackage(readRoot, relPath, task_path ? { taskPath: task_path } : {}));
      if (!loaded.ok) return textResult({ error: loaded.error, status: loaded.status }, true);
      const validation = await authorDep(() => validateDraftPackage(loaded.draft, { cwd: deps.cwd, projectRoot: readRoot, ...memoryStoreOption(deps) }));
      return textResult({
        draft: loaded.draft,
        destination: loaded.destination,
        validation,
        fileHashes: loaded.fileHashes,
        has_include: loaded.hasInclude,
      });
    }),
  );

  server.registerTool(
    "write_pipeline",
    {
      description:
        "Create or update a pipeline package on disk. Use this when the user wants a reusable catalog pipeline; use start_run with inline pipeline only for one-off runs.",
      inputSchema: writePipelineFlatSchema,
    },
    guarded(async (args: unknown) => {
      const parsed = writePipelineFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
          true,
        );
      }
      const value = parsed.data;
      if (value.mode === "create") {
        const folder = (value.directory ?? path.posix.dirname((value.path ?? "").replace(/\\/g, "/"))).replace(
          /[\\/]+$/,
          "",
        );
        const topId = (value.id ?? "").trim();
        const pipelineRaw = value.pipeline;
        const pipelineId =
          pipelineRaw &&
          typeof pipelineRaw === "object" &&
          !Array.isArray(pipelineRaw) &&
          typeof (pipelineRaw as { id?: unknown }).id === "string"
            ? (pipelineRaw as { id: string }).id.trim()
            : "";
        const id = topId || pipelineId;
        const file = `${id}.pipeline.yaml`;
        const given = value.directory !== undefined || value.path !== undefined;
        let chosen = folder;
        if (hostPlacesFiles(deps.store)) {
          const target = await authorDep(() => resolveWriteTarget(deps, value.project_root));
          const spot = await authorDep(() => placeDraftPackage(target.path, id, "create"));
          if (!spot.ok) return textResult({ error: spot.error, status: spot.status }, true);
          if (!given) chosen = spot.directory;
        } else if (!given) {
          return textResult({ error: "directory or path is required for mode create", status: 400 }, true);
        }
        const relPath = chosen === "" || chosen === "." ? file : `${chosen}/${file}`;
        const createArgs = {
          id,
          ...(value.model !== undefined ? { model: value.model } : {}),
          ...(value.agent !== undefined ? { agent: value.agent } : {}),
          ...(value.stages !== undefined ? { stages: value.stages } : {}),
          ...(value.pipeline !== undefined ? { pipeline: value.pipeline } : {}),
        };
        return mutate(
          relPath,
          "create",
          (draft) => buildCreatePipelineDraft(draft, createArgs),
          { allowInvalid: value.allow_invalid, projectRoot: value.project_root },
        );
      }
      return mutate(
        value.path!,
        "overwrite",
        (draft) => buildEditPipelineDraft(draft, { patch: value.patch! }),
        { allowInvalid: value.allow_invalid, projectRoot: value.project_root },
      );
    }),
  );

  server.registerTool(
    "write_stage",
    {
      description:
        "Create or update stages on disk. With a pipeline path, create adds a stage; update patches a stage. Without a pipeline path, create makes a standalone stage file; update with content overwrites a stage file.",
      inputSchema: writeStageFlatSchema,
    },
    guarded(async (args: unknown) => {
      const parsed = writeStageFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
          true,
        );
      }
      const value = parsed.data;
      if (isStandaloneStageCreate(value)) {
        if (!hostPlacesFiles(deps.store)) {
          const missing = !value.pipeline_directory?.trim() ? "pipeline_directory" : !value.filename?.trim() ? "filename" : undefined;
          if (missing) return textResult({ error: `${missing} is required for a standalone stage create`, status: 400 }, true);
        }
        const body = {
          pipeline_directory: value.pipeline_directory,
          filename: value.filename,
          id: value.id!,
          system_prompt: value.system_prompt!,
          ...(value.model !== undefined ? { model: value.model } : {}),
          ...(value.gate_kinds !== undefined ? { gate_kinds: value.gate_kinds } : {}),
          ...(value.skill !== undefined ? { skill: value.skill } : {}),
        };
        const stageTarget = await authorDep(() => resolveWriteTarget(deps, value.project_root));
        const filled = await authorDep(() => placed(deps.store, stageTarget.path, body, placeStage));
        const stageParsed = parseCreateStageBody(filled.ok ? filled.body : body);
        if ("ok" in stageParsed) {
          return textResult({ error: stageParsed.error, status: stageParsed.status }, true);
        }
        const result = await authorDep(() => catalogWrite(stageTarget.path, () => createStage(stageTarget.path, stageParsed)));
        if (!result.ok) {
          return textResult(
            {
              error: result.error,
              status: result.status,
              ...(result.status === 409 ? { code: "stage_EXISTS" } : {}),
            },
            true,
          );
        }
        return textResult({ ...result.stage, ...projectFields(stageTarget) });
      }
      if (value.content !== undefined) {
        const content = value.content;
        const relPath = value.path!.trim();
        const fileTarget = await authorDep(() => resolveWriteTarget(deps, value.project_root));
        const rootDir = fileTarget.path;
        const roots: CatalogRoot[] = [
          { project_root: rootDir, path: rootDir, kind: "registered", read_only: false },
        ];
        try {
          const result = await authorDep(() =>
            catalogWrite(rootDir, () => writeCatalogFile({
            inputPath: relPath,
            content,
            projectRoot: rootDir,
            roots,
              fieldName: "path",
            })),
          );
          if (!result.ok) {
            return textResult(
              {
                error: result.error,
                status: catalogFileErrorStatus(result.code),
                ...(result.code !== undefined ? { code: result.code } : {}),
                ...(result.findings !== undefined ? { findings: result.findings } : {}),
              },
              true,
            );
          }
          return textResult({
            path: result.path,
            content: result.content,
            ...(result.warnings !== undefined ? { warnings: result.warnings } : {}),
            ...projectFields(fileTarget),
          });
        } catch (err) {
          if (err instanceof CatalogPathError) {
            return textResult(
              {
                ...catalogPathErrorBody(err),
                status: err.code === "catalog_root_read_only" ? 403 : 400,
              },
              true,
            );
          }
          throw err;
        }
      }
      const stageArgs = {
        path: value.path!,
        id: value.id,
        summary: value.summary,
        system_prompt: value.system_prompt,
        model: value.model,
        entry: value.entry,
        route: value.route,
        io: value.io,
        body: value.body,
        patch: value.patch,
        pipeline_entry: value.pipeline_entry,
        uses: value.uses,
      };
      if (value.mode === "create") {
        return mutate(
          value.path!,
          "overwrite",
          (draft) => buildCreateStageDraft(draft, stageArgs),
          { allowInvalid: value.allow_invalid, projectRoot: value.project_root },
        );
      }
      return mutate(
        value.path!,
        "overwrite",
        (draft) => {
          const built = buildEditStageDraft(draft, stageArgs);
          return built;
        },
        { allowInvalid: value.allow_invalid, projectRoot: value.project_root },
      );
    }),
  );

  server.registerTool(
    "write_task",
    {
      description: "Create or update task files on disk.",
      inputSchema: writeTaskFlatSchema,
    },
    guarded(async (args: unknown) => {
      const parsed = writeTaskFlatSchema.safeParse(args);
      if (!parsed.success) {
        return textResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid arguments", status: 400 },
          true,
        );
      }
      const value = parsed.data;
      if (value.path === undefined) {
        if (value.mode === "create") {
          const merged = standaloneCreateTaskBody(value);
          if ("error" in merged) {
            return textResult({ error: merged.error, status: 400 }, true);
          }
          const taskTarget = await authorDep(() => resolveWriteTarget(deps, value.project_root));
          const filled = await authorDep(() => placed(deps.store, taskTarget.path, merged, placeTask));
          const taskParsed = parseCreateTaskBody(filled.ok ? filled.body : merged);
          if ("ok" in taskParsed) {
            return textResult({ error: taskParsed.error, status: taskParsed.status }, true);
          }
          const result = await authorDep(() => catalogWrite(taskTarget.path, () => createTask(taskTarget.path, taskParsed)));
          if (!result.ok) return textResult({ error: result.error, status: result.status }, true);
          return textResult({ task: result.task, ...projectFields(taskTarget) });
        }
        const merged = standaloneUpdateTaskBody(value);
        if ("error" in merged) {
          return textResult({ error: merged.error, status: 400 }, true);
        }
        const taskParsed = parseUpdateTaskBody(merged);
        if ("ok" in taskParsed) {
          return textResult({ error: taskParsed.error, status: taskParsed.status }, true);
        }
        const updateTarget = await authorDep(() => resolveWriteTarget(deps, value.project_root));
        const result = await authorDep(() =>
          catalogWrite(updateTarget.path, () => updateTask({
            store: deps.store,
            bootCwd: deps.cwd,
            taskId: value.id!,
            input: taskParsed,
            projectRootFilter: updateTarget.path,
          })),
        );
        if (!result.ok) return textResult({ error: result.error, status: result.status }, true);
        return textResult({ task: result.task, ...projectFields(updateTarget) });
      }
      const taskArgs = {
        id: value.id,
        goal: value.goal,
        filename: value.filename,
        body: value.body,
        patch: value.patch,
      };
      if (value.mode === "create") {
        return mutate(value.path, "overwrite", (draft) => buildCreateTaskDraft(draft, taskArgs), {
          allowInvalid: value.allow_invalid,
          projectRoot: value.project_root,
        });
      }
      return mutate(
        value.path,
        "overwrite",
        (draft) => buildEditTaskDraft(draft, taskArgs),
        {
          taskPath: value.task_path!,
          allowInvalid: value.allow_invalid,
          projectRoot: value.project_root,
        },
      );
    }),
  );

}
