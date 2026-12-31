import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiAgentAdapter, resolveStageToolNames } from "../src/agent/piAdapter.js";
import type { StageRunInput } from "../src/agent/port.js";
import { openSessionStep } from "../src/agent/sessionStep.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRefusingToolExecutor } from "../src/toolExecutor/refusing.js";
import {
  bindPiAgentDirEnv,
  buildStageRoots,
} from "../src/runtime/stageRoots.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const captured = vi.hoisted(() => ({
  tools: [] as string[][],
  sessions: [] as AgentSession[],
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: async (
      options: Parameters<typeof actual.createAgentSession>[0],
    ) => {
      captured.tools.push([...(options?.tools ?? [])]);
      const result = await actual.createAgentSession(options);
      captured.sessions.push(result.session);
      result.session.prompt = async () => {};
      return result;
    },
  };
});

const ECHO_SERVER = path.resolve("examples/stage-mcp/echo-mcp.mjs");
const RAW_SERVER = path.resolve("tests/fixtures/raw-mcp-server.mjs");
const LONG_TOOL = "a_tool_whose_name_is_long_enough_that_the_prefixed_name_passes_sixty_four";

describe("stage MCP with the real pi-mcp-adapter", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    captured.tools.length = 0;
    captured.sessions.length = 0;
    for (const dir of cleanup.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exposes the declared direct tools on a cold metadata cache, without mcpScript or the mcp gateway", async () => {
    await withIsolatedHome(async () => {
      const runWs = await mkdtemp(path.join(tmpdir(), "sf-pi-real-mcp-"));
      cleanup.push(runWs);
      const roots = buildStageRoots(runWs, "clarify");
      const unbind = bindPiAgentDirEnv(roots.agentDir);
      try {
        const input: StageRunInput = {
          owner: LOCAL_OWNER,
          roots,
          stage: {
            id: "clarify",
            system_prompt: "x",
            model: "anthropic/claude-sonnet-4-5",
          },
          task: { id: "t", goal: "g" },
          priorEnvelope: null,
          resolvedMcpServers: {
            echo: { command: process.execPath, args: [ECHO_SERVER], cwd: process.cwd() },
          },
        };
        expect(existsSync(path.join(roots.agentDir, "mcp-cache.json"))).toBe(false);

        await new PiAgentAdapter().runStage(input);

        expect(captured.tools).toHaveLength(1);
        expect(captured.tools[0]).toEqual([
          ...resolveStageToolNames("emit_stage_envelope", "write_stage_artifact"),
          "working_state",
          "echo_echo",
        ]);
        const active = captured.sessions[0]!.getActiveToolNames();
        expect(active).toContain("echo_echo");
        expect(active).not.toContain("mcp");
        expect(active).not.toContain("mcpScript");
        expect(existsSync(path.join(roots.agentDir, "mcp-cache.json"))).toBe(true);
      } finally {
        unbind();
      }
    });
  }, 60_000);

  /** Runs one stage on the raw server and returns the session's MCP tool names. */
  async function stageTools(stage: Partial<StageRunInput["stage"]>): Promise<{ allowed: string[]; registered: string[] }> {
    return withIsolatedHome(async () => {
      const runWs = await mkdtemp(path.join(tmpdir(), "sf-pi-real-mcp-"));
      cleanup.push(runWs);
      const roots = buildStageRoots(runWs, "clarify");
      const unbind = bindPiAgentDirEnv(roots.agentDir);
      try {
        await new PiAgentAdapter().runStage({
          owner: LOCAL_OWNER,
          roots,
          stage: { id: "clarify", system_prompt: "x", model: "anthropic/claude-sonnet-4-5", ...stage },
          task: { id: "t", goal: "g" },
          priorEnvelope: null,
          resolvedMcpServers: { raw: { command: process.execPath, args: [RAW_SERVER], cwd: process.cwd() } },
        });
        const isMcp = (name: string) => name.startsWith("raw_") || name.startsWith("mcp");
        return {
          allowed: captured.tools[0]!.filter(isMcp),
          registered: captured.sessions[0]!.getAllTools().map((tool) => tool.name).filter(isMcp),
        };
      } finally {
        unbind();
      }
    });
  }

  it("shortens only names over 64 characters, and registers no deferred, codemode or tool_search tool", async () => {
    const { allowed, registered } = await stageTools({ mcp: ["raw"] });
    expect(allowed).toHaveLength(3);
    expect(allowed.slice(0, 2)).toEqual(["raw_inspect", "raw_dotted_name"]);
    expect(allowed[2]).toMatch(/^raw_a_tool_whose_name_is_long.*_[0-9a-f]{8}$/);
    expect(allowed[2]).toHaveLength(64);
    expect(registered.sort()).toEqual([...allowed].sort());
    expect(captured.sessions[0]!.getAllTools().map((tool) => tool.name)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(codemode|tool_search)$/)]),
    );
  }, 60_000);

  // Vitest also fails on an unhandled rejection, which would end a stage worker.
  it("fails the stage with a clear message when a server cannot start", async () => {
    await withIsolatedHome(async () => {
      const runWs = await mkdtemp(path.join(tmpdir(), "sf-pi-real-mcp-"));
      cleanup.push(runWs);
      const roots = buildStageRoots(runWs, "clarify");
      const unbind = bindPiAgentDirEnv(roots.agentDir);
      try {
        const result = await new PiAgentAdapter().runStage({
          owner: LOCAL_OWNER,
          roots,
          stage: { id: "clarify", system_prompt: "x", model: "anthropic/claude-sonnet-4-5" },
          task: { id: "t", goal: "g" },
          priorEnvelope: null,
          resolvedMcpServers: { missing: { command: path.join(runWs, "no-such-server"), args: [] } },
        });
        expect(result).toMatchObject({
          ok: false,
          reason: 'MCP server "missing" failed to connect (status: failed)',
        });
      } finally {
        unbind();
      }
    });
  }, 60_000);

  it("matches a YAML tool allowlist by the server's own names, dotted and over-long ones included", async () => {
    const { allowed } = await stageTools({ mcp: ["raw"], mcp_tools: { raw: ["dotted.name", LONG_TOOL] } });
    expect(allowed).toHaveLength(2);
    expect(allowed[0]).toBe("raw_dotted_name");
    expect(allowed[1]).toHaveLength(64);
  }, 60_000);

  it("covers a shortened tool with its server's star when another server is limited", async () => {
    const { allowed } = await stageTools({ mcp: ["raw", "other"], mcp_tools: { raw: ["*"], other: ["only_this"] } });
    expect(allowed).toHaveLength(3);
    expect(allowed[2]).toHaveLength(64);
  }, 60_000);

  it("passes resolved values on as written, refuses changed arguments and does not offer the client's roots", async () => {
    await withIsolatedHome(async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-pi-real-mcp-"));
      cleanup.push(root);
      const unbind = bindPiAgentDirEnv(path.join(root, "agent"));
      process.env.SF_TEST_HOST_SECRET = "host-secret";
      try {
        const faux = createFauxCore({ models: [{ id: "tiny", contextWindow: 100_000, maxTokens: 1000 }] });
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("literal_inspect", {})),
          fauxAssistantMessage(fauxToolCall("literal_inspect", { n: 1.5 })),
          fauxAssistantMessage("done"),
        ]);
        const modelAccess: ModelAccess = {
          async openModelRuntime() {
            const runtime = await ModelRuntime.create({ refreshOnCreate: false });
            runtime.registerProvider("faux-mcp", {
              api: faux.api,
              streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
              baseUrl: "http://localhost:0",
              apiKey: "test",
              models: [{
                id: "tiny", name: "tiny", contextWindow: 100_000, maxTokens: 1000, input: ["text"], reasoning: false,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              }],
            });
            return runtime;
          },
        };
        const value = "a-${SF_TEST_HOST_SECRET:-x}-b";
        const opened = await openSessionStep({
          owner: LOCAL_OWNER,
          purpose: "stage",
          modelAccess,
          modelRef: "faux-mcp/tiny",
          cwd: root,
          agentDir: path.join(root, "agent"),
          sessionManager: SessionManager.inMemory(root),
          systemPrompt: "x",
          context: { workingState: false },
          mcp: {
            lifecycle: "eager",
            servers: {
              // Not "raw": an earlier test's session may still write its own entry to the shared metadata cache.
              literal: {
                command: process.execPath,
                args: [RAW_SERVER, value],
                env: { SF_REPORT_ENV: "SF_VALUE", SF_VALUE: value },
                cwd: process.cwd(),
              },
            },
          },
          tools: () => ({ names: ["literal_inspect"], custom: [], builtins: { executor: createRefusingToolExecutor({ owner: LOCAL_OWNER, id: "none", root, reason: "none" }) } }),
        });
        if (!opened.ok) throw new Error(opened.failure.message);
        const { session } = opened.step;
        // The module mock stubs prompt; drive the agent loop directly.
        await session.agent.prompt([{ role: "user", content: "go", timestamp: Date.now() }]);
        const [result, refused] = session.agent.state.messages
          .filter((message) => message.role === "toolResult")
          .map((message) => (message as { content: Array<{ text: string }> }).content[0]!.text);
        expect(refused).toContain("n: expected integer, got number");
        const seen = JSON.parse(result!) as {
          args: string[];
          env: Record<string, string>;
          clientCapabilities: Record<string, unknown>;
        };
        expect(seen.args).toEqual([value]);
        expect(seen.env).toEqual({ SF_VALUE: value });
        expect(seen.clientCapabilities).not.toHaveProperty("roots");
        await opened.step.shutdown();
      } finally {
        delete process.env.SF_TEST_HOST_SECRET;
        unbind();
      }
    });
  }, 60_000);
});
