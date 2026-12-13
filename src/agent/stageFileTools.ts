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
}): ReturnType<typeof defineTool>[] {
  const { executor } = options;
  if (executor.kind === "container") {
    const sandbox = {
      executor,
      ...(options.readonlyDir !== undefined ? { readonlyDir: options.readonlyDir } : {}),
      ...(options.missingFileGuidance !== undefined
        ? { missingFileGuidance: options.missingFileGuidance }
        : {}),
    };
    return [
      defineTool({ ...createSandboxReadTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxWriteTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxEditTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxBashTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxGrepTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxFindTool(sandbox), constrainedSampling: SAMPLING }),
      defineTool({ ...createSandboxLsTool(sandbox), constrainedSampling: SAMPLING }),
    ];
  }
  const cwd = executor.workspace.root;
  const treeOptions =
    options.workspaceLabel !== undefined ? { executor, workspaceLabel: options.workspaceLabel } : { executor };
  return [
    defineTool({ ...createWorkingTreeGrepTool(treeOptions), constrainedSampling: SAMPLING }),
    defineTool({ ...createWorkingTreeFindTool(treeOptions), constrainedSampling: SAMPLING }),
    defineTool({ ...createWorkingTreeLsTool(treeOptions), constrainedSampling: SAMPLING }),
    defineTool(createReadToolDefinition(cwd, { operations: toReadOperations(executor) })),
    defineTool(createWriteToolDefinition(cwd, { operations: toWriteOperations(executor) })),
    defineTool(createEditToolDefinition(cwd, { operations: toEditOperations(executor) })),
    defineTool(createBashToolDefinition(cwd, { operations: toBashOperations(executor) })),
  ];
}
