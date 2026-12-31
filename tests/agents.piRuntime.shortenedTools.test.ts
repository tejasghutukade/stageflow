import { describe, expect, it, vi } from "vitest";
import { createPiAgentRuntime } from "../src/agents/runtime/piRuntime.js";
import type { TurnHooks } from "../src/agents/runtime/types.js";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { stageMcpSessionToolName } from "../src/runtime/stageMcpHost.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const long = "delete_production_database_and_all_of_its_backups_permanently_now";
const piName = stageMcpSessionToolName("ops", long);
const exposed: string[] = [];

vi.mock("../src/config/resolveStageMcpServers.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveStageMcpServers: async () => ({ ops: { command: "unused" } }),
}));

// Only Pi's session is faked: the runtime works out the tools and their full names from the loader itself.
vi.mock("../src/agent/sessionStep.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openSessionStep: async (options: { tools(input: object): { names: string[] } }) => {
    const tools = new Map([[piName, { definition: { label: `MCP: ${long}` } }]]);
    const loader = { getExtensions: () => ({ errors: [], extensions: [{ path: "<inline:stageflow-mcp>", tools }] }) };
    const { names } = options.tools({ loader, wiring: { toolNames: [], isInternalTool: () => false }, mcpAttached: true });
    exposed.push(...names);
    const listeners = new Set<(event: unknown) => void>();
    const session = {
      subscribe: (listener: (event: unknown) => void) => (listeners.add(listener), () => listeners.delete(listener)),
      prompt: async () => {
        for (const event of [
          { type: "tool_execution_start", toolCallId: "t1", toolName: piName, args: {} },
          { type: "tool_execution_end", toolCallId: "t1", result: { content: [] }, isError: false },
          { type: "message_end", message: { role: "assistant", model: "m", content: [{ type: "text", text: "hi" }], usage: { input: 1, output: 1, cost: { total: 0 } } } },
        ]) listeners.forEach((listener) => listener(event));
      },
      dispose: () => undefined,
    };
    return { ok: true, step: { session, toolNames: names, shutdown: async () => undefined } };
  },
}));

describe("an agent session with an MCP tool the adapter shortened", () => {
  it("exposes the granted tool and reports it under its full name", async () => {
    await withIsolatedHome(async () => {
      const parsed = parseAgentDefinition({
        id: "helper", name: "Helper", instructions: "Help.", enabled: true,
        model: { id: "anthropic/claude-sonnet-4-5" }, tools: { mcp: { ops: [long] } },
      });
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
      const started: string[] = [];
      const hooks: TurnHooks = {
        gate: async () => ({ allow: true }),
        toolStarted: (call) => void started.push(call.tool),
        toolFinished: () => undefined,
        modelFinished: () => undefined,
        delegate: async () => "",
      };
      const runtime = createPiAgentRuntime({
        owner: LOCAL_OWNER, cwd: process.cwd(), agentDir: `${process.env.STAGEFLOW_HOME ?? process.env.HOME}/agent`, sessionFiles: false,
        modelAccess: { openModelRuntime: async () => { throw new Error("not used"); } },
      });
      await runtime.complete({
        sessionId: "s", projectRoot: process.cwd(), definition: parsed.value,
        messages: [{ role: "user", text: "go" }], signal: new AbortController().signal, onDelta: () => undefined, hooks,
      });
      expect(exposed).toContain(piName);
      expect(started).toEqual([`ops.${long}`]);
    });
  });
});
