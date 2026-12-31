import type { AgentDefinition } from "../config/loadAgent.js";
import { mcpToolScope } from "../mcp/toolScopes.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { grantedStageflowTools, STAGEFLOW_GRANT_PREFIX, TOOL_META } from "../toolkit/meta.js";
import type { AgentStorePort } from "./storePort.js";

/** Stageflow tools that change what an agent is or is told, or which revision runs. */
const AGENT_AUTHORING_TOOLS: ReadonlySet<string> = new Set(["save_agent", "set_agent_enabled", "agent_chat", "publish_channel"]);

export function grantsManageTools(definition: AgentDefinition): boolean {
  return grantedStageflowTools(definition.tools.stageflow).some((tool) => mcpToolScope(tool) === "manage");
}

/** Whether this agent, or one it delegates to, is granted a tool that needs `manage`. */
export async function agentHoldsManageTools(
  store: AgentStorePort,
  owner: OwnerScope,
  projectKey: string,
  definition: AgentDefinition,
  seen = new Set<string>(),
): Promise<boolean> {
  if (grantsManageTools(definition)) return true;
  for (const agentId of definition.sub_agents) {
    if (seen.has(agentId)) continue;
    seen.add(agentId);
    const row = await store.getDefinition(owner, projectKey, agentId);
    const revision = row && row.currentRevision > 0 ? await store.getRevision(owner, projectKey, agentId, row.currentRevision) : undefined;
    if (revision && (await agentHoldsManageTools(store, owner, projectKey, revision.definition, seen))) return true;
  }
  return false;
}

/** Whether approving this pending call needs `manage`, given whether its agent holds manage tools. */
export function approvalNeedsManage(grantId: string, payload: unknown, holdsManageTools: boolean): boolean {
  if (!grantId.startsWith(STAGEFLOW_GRANT_PREFIX)) return false;
  const tool = grantId.slice(STAGEFLOW_GRANT_PREFIX.length);
  if (!(tool in TOOL_META)) return false;
  return mcpToolScope(tool, payload) === "manage" || (holdsManageTools && AGENT_AUTHORING_TOOLS.has(tool));
}
