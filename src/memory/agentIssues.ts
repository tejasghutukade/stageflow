import type { AgentIssue } from "../config/loadAgent.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { currentMemoryOwner, inspectMemory, memoryStoreOr } from "./host.js";
import type { MemoryStorePort } from "./store.js";

const MESSAGE: Record<string, (id: string) => string> = {
  MEMORY_NOT_FOUND: (id) => `Memory "${id}" does not exist. Create it before attaching it.`,
  MEMORY_MISMATCH: (id) => `Memory "${id}" does not match the id in its file.`,
  MEMORY_UNREADABLE: (id) => `Memory "${id}" could not be read.`,
  MEMORY_INVALID_ID: (id) => `Memory "${id}" is not a valid id.`,
};

/** Hard errors for an agent that names a memory its owner does not have in `store` (default: the folders under `$STAGEFLOW_HOME`). */
export async function agentMemoryIssues(
  ids: readonly string[] | undefined,
  owner: OwnerScope = currentMemoryOwner(),
  store?: MemoryStorePort,
): Promise<AgentIssue[]> {
  if (!ids?.length) return [];
  const memories = memoryStoreOr(store);
  const issues: AgentIssue[] = [];
  for (const [index, id] of ids.entries()) {
    const inspected = await inspectMemory(memories, owner, id);
    if (inspected.ok) continue;
    issues.push({
      path: `memories.${index}`,
      code: "agent.memory_unavailable",
      message: (MESSAGE[inspected.code] ?? MESSAGE.MEMORY_UNREADABLE)(id),
    });
  }
  return issues;
}
