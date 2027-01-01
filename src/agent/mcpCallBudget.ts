/** How many MCP calls one stage attempt, or one agent turn, may make. A Host-wide setting. */
export const MCP_CALL_LIMIT_ENV = "STAGEFLOW_MCP_CALL_LIMIT";

export const DEFAULT_MCP_CALL_LIMIT = 100;

export function mcpCallLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env[MCP_CALL_LIMIT_ENV]?.trim() || Number.NaN);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MCP_CALL_LIMIT;
}

export type McpCallBudget = {
  /** Counts one call. Returns why it may not run once the limit is used up. */
  take(): string | undefined;
  reset(): void;
};

export function createMcpCallBudget(limit: number = mcpCallLimit(), used = 0): McpCallBudget {
  let calls = used;
  return {
    take() {
      if (calls >= limit) {
        return `The limit of ${limit} MCP calls is used up, so this call did not run. Do not call MCP tools again; finish with what you have.`;
      }
      calls += 1;
      return undefined;
    },
    reset() {
      calls = 0;
    },
  };
}
