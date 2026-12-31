import type { AgentDefinition } from "../config/loadAgent.js";
import { mcpToolScope } from "../mcp/toolScopes.js";
import { grantedStageflowTools, STAGEFLOW_GRANT_PREFIX, TOOL_META } from "../toolkit/meta.js";

/** Stageflow tools that change what an agent is or is told. */
const AGENT_AUTHORING_TOOLS: ReadonlySet<string> = new Set(["save_agent", "set_agent_enabled", "agent_chat"]);

export function grantsManageTools(definition: AgentDefinition): boolean {
  return grantedStageflowTools(definition.tools.stageflow).some((tool) => mcpToolScope(tool) === "manage");
}

/** Whether approving this pending call needs `manage`, given whether its agent holds manage tools. */
export function approvalNeedsManage(grantId: string, payload: unknown, holdsManageTools: boolean): boolean {
  if (!grantId.startsWith(STAGEFLOW_GRANT_PREFIX)) return false;
  const tool = grantId.slice(STAGEFLOW_GRANT_PREFIX.length);
  if (!(tool in TOOL_META)) return false;
  return mcpToolScope(tool, payload) === "manage" || (holdsManageTools && AGENT_AUTHORING_TOOLS.has(tool));
}
