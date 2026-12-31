import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
} from "@earendil-works/pi-coding-agent";
import type { ToolExecutor } from "../toolExecutor/types.js";
import {
  toBashOperations,
  toEditOperations,
  toReadOperations,
  toWriteOperations,
} from "../toolExecutor/piOperations.js";
import {
  createSandboxBashTool,
  createSandboxEditTool,
  createSandboxFindTool,
  createSandboxGrepTool,
  createSandboxLsTool,
  createSandboxReadTool,
  createSandboxWriteTool,
  createWorkingTreeFindTool,
  createWorkingTreeGrepTool,
  createWorkingTreeLsTool,
  type WorkingTreeWorkspaceLabel,
} from "./sandboxPiTools.js";

const SAMPLING = { type: "json_schema", strict: "prefer" } as const;

/** A better error for a `read` or `edit` of a path that does not exist, or undefined to keep the tool's own. */
export type MissingFileHint = (path: string) => Promise<string | undefined>;

type StageFileTool = ReturnType<typeof defineTool>;

/** `read` and `edit` keep their behaviour; only the error for a path with no file is replaced by the hint. */
function withMissingFileHint(tool: StageFileTool, executor: ToolExecutor, hint: MissingFileHint): StageFileTool {
  if (tool.name !== "read" && tool.name !== "edit") return tool;
  const better = async (params: unknown): Promise<string | undefined> => {
    const requested = (params as { path?: unknown } | null)?.path;
    if (typeof requested !== "string" || requested === "") return undefined;
    const target = path.resolve(executor.workspace.root, requested);
    try {
      await executor.access(target);
      return undefined;
    } catch {
      return hint(requested);
    }
  };
  const execute: StageFileTool["execute"] = async (...args) => {
    let result: Awaited<ReturnType<StageFileTool["execute"]>>;
    try {
      result = await tool.execute(...args);
    } catch (err) {
      const message = await better(args[1]);
      if (message === undefined) throw err;
      throw new Error(message);
    }
    if ((result as { isError?: boolean }).isError !== true) return result;
    const message = await better(args[1]);
    return message === undefined ? result : { ...result, content: [{ type: "text" as const, text: message }] };
  };
  return { ...tool, execute };
}

/**
 * The file and shell tools a stage session gets, all backed by one executor: the sandbox tools for a
 * container executor, Pi's own `read`, `write`, `edit` and `bash` plus the working-tree search tools
 * for a host executor. No tool reaches the filesystem, a process or docker except through the executor.
 */
export function createStageFileTools(options: {
  executor: ToolExecutor;
  readonlyDir?: string;
  missingFileGuidance?: string;
  workspaceLabel?: WorkingTreeWorkspaceLabel;
  missingFileHint?: MissingFileHint;
}): ReturnType<typeof defineTool>[] {
  const { executor, missingFileHint } = options;
  const hinted = (tools: StageFileTool[]) =>
    missingFileHint === undefined ? tools : tools.map((tool) => withMissingFileHint(tool, executor, missingFileHint));
  if (executor.kind === "container") {
    const sandbox = {
      executor,
      ...(options.readonlyDir !== undefined ? { readonlyDir: options.readonlyDir } : {}),
      ...(options.missingFileGuidance !== undefined
        ? { missingFileGuidance: options.missingFileGuidance }
        : {}),
    };
    return hinted([
      defineTool({ ...createSandboxReadTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxWriteTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxEditTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxBashTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxGrepTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxFindTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxLsTool(sandbox), constrainedSampling: SAMPLING }),
    ]);
  }
  const cwd = executor.workspace.root;
  const treeOptions =
    options.workspaceLabel !== undefined ? { executor, workspaceLabel: options.workspaceLabel } : { executor };
  return hinted([
    defineTool({ ...createWorkingTreeGrepTool(treeOptions), constrainedSampling: SAMPLING }),
    defineTool({ ...createWorkingTreeFindTool(treeOptions), constrainedSampling: SAMPLING }),
    defineTool({ ...createWorkingTreeLsTool(treeOptions), constrainedSampling: SAMPLING }),
    defineTool(createReadToolDefinition(cwd, { operations: toReadOperations(executor) })),
    defineTool(createWriteToolDefinition(cwd, { operations: toWriteOperations(executor) })),
    defineTool(createEditToolDefinition(cwd, { operations: toEditOperations(executor) })),
    defineTool(createBashToolDefinition(cwd, { operations: toBashOperations(executor) })),
  ]);
}
