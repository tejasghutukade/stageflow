import type { McpServer } from "@modelcontextprotocol/server";
import { callerMay, insufficientScopeBody, type ControlScope } from "../owner/access.js";
import { textResult } from "./toolResults.js";

/** The one place that says which scope each MCP tool needs. A tool missing here needs `manage` and fails a test. */
export const MCP_TOOL_SCOPES: Readonly<Record<string, ControlScope>> = {
  get_started: "read",
  list_catalog: "read",
  validate: "read",
  read_pipeline: "read",
  get_run: "read",
  run_stats: "read",
  get_stage: "read",
  run_files: "read",
  wait_run: "read",
  list_waiting: "read",
  get_trigger: "read",
  get_agent: "read",
  get_agent_session: "read",
  get_memory: "read",
  get_eval: "read",
  get_eval_run: "read",
  get_eval_results: "read",
  compare_eval_runs: "read",
  get_eval_failures: "read",
  get_function: "read",
  get_artifact: "read",

  import_task: "drive",
  start_run: "drive",
  stage_action: "drive",
  cancel_run: "drive",
  abandon_stage: "drive",
  delete_runs: "drive",
  answer_gate: "drive",
  decide_feedback_loop: "drive",
  save_trigger: "drive",
  fire_trigger: "drive",
  publish_channel: "drive",
  save_agent: "drive",
  set_agent_enabled: "drive",
  archive_agent: "drive",
  agent_chat: "drive",
  stop_agent_session: "drive",
  decide_agent_action: "drive",
  write_pipeline: "drive",
  write_stage: "drive",
  write_task: "drive",
  save_memory: "drive",
  delete_memory_card: "drive",
  run_eval: "drive",
  sort_eval_failures: "drive",
  calibrate_eval_grader: "drive",
  cancel_eval_run: "drive",
  try_eval_case: "drive",
  save_eval: "drive",
  save_dataset: "drive",
  review_eval_results: "drive",
  delete_eval_run: "drive",
  save_function: "drive",
  // Runs the function's code.
  test_function: "drive",
  delete_function: "drive",
  save_artifact: "drive",
  refresh_artifact: "drive",
  delete_artifact: "drive",
  promote_artifact: "drive",

  probe_project_mcp: "manage",
  get_connection: "manage",
  save_connection: "manage",
  test_connection: "manage",
  remove_connection: "manage",
};

export function mcpToolScope(name: string, args?: unknown): ControlScope {
  // Checking a recipient reads the connection it names.
  if (name === "validate" && (args as { kind?: unknown } | undefined)?.kind === "connection_recipient") return "manage";
  return MCP_TOOL_SCOPES[name] ?? "manage";
}

/** Every tool answers `insufficient_scope` to a caller below its scope: over MCP, and from the Guide and agents. */
export function withToolScope(server: McpServer): McpServer {
  const registerTool = (name: string, config: unknown, handler: (args: unknown, ctx: unknown) => unknown) => {
    const guarded = async (args: unknown, ctx: unknown) => {
      const required = mcpToolScope(name, args);
      if (!callerMay(required)) return textResult({ ...insufficientScopeBody(required), status: 403 }, true);
      return handler(args, ctx);
    };
    return (server.registerTool as (n: string, c: unknown, h: unknown) => unknown)(name, config, guarded);
  };
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") return registerTool;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
