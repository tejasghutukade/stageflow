import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  freezeHostLoginServers,
  hostLoginAttemptKey,
  resetFrozenHostLoginServersForTests,
} from "../src/config/hostLoginMcp.js";
import { OAUTH_FILE_KEY_ENV } from "../src/config/mcpOAuth.js";
import { LEAKED_TOOL_CALL_ERROR } from "../src/agent/stageTurnDriver.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import { claudeSessionMarkerPath } from "../src/agent/claudeSession.js";
import type { StageRunInput } from "../src/agent/port.js";

type MockToolDef = {
  name: string;
  description: string;
  handler: (args: unknown, extra: unknown) => Promise<{ content: unknown[]; isError?: boolean }>;
};

let lastQueryOptions: Record<string, unknown> | undefined;
let lastInterruptSpy: ReturnType<typeof vi.fn> | undefined;
let queryImpl: (options: Record<string, unknown>) => AsyncGenerator<unknown>;

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (
    name: string,
    description: string,
    _inputSchema: unknown,
    handler: MockToolDef["handler"],
  ): MockToolDef => ({ name, description, handler }),
  createSdkMcpServer: (opts: { name: string; tools: MockToolDef[] }) => ({
    type: "sdk",
    name: opts.name,
    instance: { tools: opts.tools },
  }),
  query: vi.fn((params: { options: Record<string, unknown> }) => {
    lastQueryOptions = params.options;
    const generator = queryImpl(params.options) as AsyncGenerator<unknown> & {
      interrupt?: ReturnType<typeof vi.fn>;
    };
    lastInterruptSpy = vi.fn().mockResolvedValue(undefined);
    generator.interrupt = lastInterruptSpy;
    return generator;
  }),
}));

function findTool(options: Record<string, unknown>, name: string): MockToolDef {
  const mcpServers = options.mcpServers as Record<
    string,
    { instance: { tools: MockToolDef[] } }
  >;
  const server = mcpServers.stageflow;
  const found = server.instance.tools.find((t) => t.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found;
}

function baseInput(overrides: Partial<StageRunInput["stage"]> = {}): StageRunInput {
  return {
    owner: LOCAL_OWNER,
    roots: buildStageRoots("/tmp/claude-adapter-test-ws", "review"),
    stage: {
      id: "review",
      system_prompt: "Review the change.",
      model: "anthropic/claude-sonnet-4-5",
      gate_kinds: [],
      ...overrides,
    },
    task: { id: "t1", goal: "review a change" },
    priorEnvelope: null,
  };
}

async function* emptyStream(): AsyncGenerator<unknown> {
  // no messages, no emit call — simulates a turn that ends without emitting
}

function initMessage(
  sessionId: string,
  mcpServers: Array<{ name: string; status: string; error?: string }> = [],
) {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd: "/tmp",
    tools: [],
    mcp_servers: mcpServers,
    model: "claude-sonnet-4-5",
    permissionMode: "bypassPermissions",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    apiKeySource: "none",
    claude_code_version: "test",
    uuid: "u-init",
  };
}

function userToolResultMessage(toolCallId: string, content: unknown) {
  return {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: toolCallId, content, is_error: false },
      ],
    },
    parent_tool_use_id: null,
  };
}

async function newAdapter() {
  const { ClaudeAgentAdapter } = await import("../src/agent/claudeAdapter.js");
  return new ClaudeAgentAdapter();
}

function modelUsageResult(cost: number, inputTokens: number, outputTokens: number) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    total_cost_usd: cost,
    modelUsage: {
      "claude-sonnet-4-5": {
        inputTokens,
        outputTokens,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: cost,
        contextWindow: 200000,
        maxOutputTokens: 8192,
      },
    },
  };
}


describe("ClaudeAgentAdapter — preflight", () => {
  it.each([
    { name: "a stage that declares a skill", stage: { skill: "reviewer" }, reason: /skill/ },
    { name: "a stage that declares channels", stage: { channels: [{ connection: "ops", to: "C0123ABCD", operations: ["send"] }] }, reason: /channels/ },
    {
      name: "a stage whose pipeline lists memories",
      stage: { memories: ["candidate-pool"] },
      reason: /read_memory[\s\S]*replace_memory[\s\S]*add_memory_card[\s\S]*update_memory_card[\s\S]*read_memory_card[\s\S]*search_memory_cards/,
    },
    { name: "a non-anthropic model", stage: { model: "openai/gpt-5" }, reason: /anthropic/ },
    {
      name: "a malformed model string with no provider prefix",
      stage: { model: "claude-sonnet-4-5" },
      reason: /must be "anthropic\/<model>"/,
    },
  ])("rejects $name", async ({ stage, reason }) => {
    const adapter = await newAdapter();
    const result = await adapter.runStage(baseInput(stage));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });
});

describe("ClaudeAgentAdapter — run loop", () => {
  it("passes the derived model and a sealed, custom system prompt to query()", async () => {
    queryImpl = emptyStream;
    const adapter = await newAdapter();
    await adapter.runStage(baseInput());
    expect(lastQueryOptions?.model).toBe("claude-sonnet-4-5");
    expect(lastQueryOptions?.systemPrompt).toEqual({
      type: "custom",
      prompt: "Review the change.",
    });
    expect(lastQueryOptions?.settingSources).toEqual([]);
    expect(lastQueryOptions?.permissionMode).toBe("bypassPermissions");
    expect(lastQueryOptions?.strictMcpConfig).toBe(true);
    expect(lastQueryOptions?.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
    expect(Object.keys((lastQueryOptions?.mcpServers as object) ?? {})).toEqual(["stageflow"]);
    const registered = (
      lastQueryOptions?.mcpServers as Record<string, { instance: { tools: MockToolDef[] } }>
    ).stageflow.instance.tools.map((t) => t.name);
    expect(registered).toEqual(
      expect.arrayContaining(["emit_stage_envelope", "write_stage_artifact"]),
    );
    expect(registered).not.toContain("ask_operator");

    await adapter.runStage({ ...baseInput(), resolvedMcpServers: {} });
    expect(Object.keys((lastQueryOptions?.mcpServers as object) ?? {})).toEqual(["stageflow"]);
    expect(lastQueryOptions?.settingSources).toEqual([]);
    expect(lastQueryOptions?.strictMcpConfig).toBe(true);
  });

  it.each([
    {
      name: "a stdio github server",
      snapshot: { github: { command: "npx", args: ["-y", "pkg"] } } as Record<
        string,
        Record<string, unknown>
      >,
      expected: { github: { command: "npx", args: ["-y", "pkg"], alwaysLoad: true } },
    },
    {
      name: "two stdio servers in snapshot order",
      snapshot: {
        github: { command: "npx", args: ["-y", "pkg"] },
        slack: { command: "npx", args: ["-y", "slack"] },
      } as Record<string, Record<string, unknown>>,
      expected: {
        github: { command: "npx", args: ["-y", "pkg"], alwaysLoad: true },
        slack: { command: "npx", args: ["-y", "slack"], alwaysLoad: true },
      },
    },
    {
      name: "an HTTP server",
      snapshot: { remote: { type: "http", url: "https://example.invalid/mcp" } } as Record<
        string,
        Record<string, unknown>
      >,
      expected: {
        remote: { type: "http", url: "https://example.invalid/mcp", alwaysLoad: true },
      },
    },
  ])("merges $name beside stageflow with alwaysLoad, without mutating the input", async ({ snapshot, expected }) => {
    queryImpl = emptyStream;
    const adapter = await newAdapter();
    await adapter.runStage({ ...baseInput(), resolvedMcpServers: snapshot });
    const mcpServers = lastQueryOptions?.mcpServers as Record<string, Record<string, unknown>>;
    expect(Object.keys(mcpServers)).toEqual(["stageflow", ...Object.keys(expected)]);
    for (const [name, entry] of Object.entries(expected)) {
      expect(mcpServers[name]).toMatchObject(entry);
      expect(snapshot[name]).not.toHaveProperty("alwaysLoad");
    }
    expect(lastQueryOptions?.settingSources).toEqual([]);
    expect(lastQueryOptions?.strictMcpConfig).toBe(true);
  });


  it("keeps query() cwd as the agent workspace and passes stamped per-server cwd", async () => {
    queryImpl = emptyStream;
    const adapter = await newAdapter();
    const input = baseInput();
    const projectRoot = "/factory/catalog-root";
    await adapter.runStage({
      ...input,
      resolvedMcpServers: {
        echo: {
          command: "npx",
          args: [path.resolve(projectRoot, "examples/stage-mcp/echo-mcp.mjs")],
          cwd: projectRoot,
        },
      },
    });
    const mcpServers = lastQueryOptions?.mcpServers as Record<string, Record<string, unknown>>;
    expect(lastQueryOptions?.cwd).toBe(input.roots.cwd);
    expect(lastQueryOptions?.cwd).not.toBe(projectRoot);
    expect(mcpServers.echo).toMatchObject({
      command: "npx",
      args: [path.resolve(projectRoot, "examples/stage-mcp/echo-mcp.mjs")],
      cwd: projectRoot,
      alwaysLoad: true,
    });
  });

  it("returns ok:true when emit_stage_envelope is called with status=success", async () => {
    queryImpl = async function* (options) {
      const emitTool = findTool(options, "emit_stage_envelope");
      await emitTool.handler(
        { status: "success", summary: "done", artifacts: [] },
        undefined,
      );
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage(baseInput());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.envelope.summary).toBe("done");
  });

  it.each([
    { name: "the result message directly follows the emit", userFrames: 0, cost: 0.0042, input: 120, output: 30 },
    {
      name: "the tool_result 'user' frame (the real SDK order) precedes 'result'",
      userFrames: 1,
      cost: 0.0099,
      input: 200,
      output: 60,
    },
    {
      name: "an extra trailing 'user' frame lands between the tool-result and 'result'",
      userFrames: 2,
      cost: 0.0055,
      input: 90,
      output: 20,
    },
  ])("captures cost/tokens from modelUsage onto the completed result when $name", async ({ userFrames, cost, input, output }) => {
    // Real query() sequence: emit_stage_envelope's tool_result lands on a
    // "user" message BEFORE the turn-summary "result" message, and after
    // interrupt() the stream can emit further "user" frames. The adapter must
    // keep draining (within budget) until "result" so usage is not lost.
    queryImpl = async function* (options) {
      const emitTool = findTool(options, "emit_stage_envelope");
      await emitTool.handler({ status: "success", summary: "done", artifacts: [] }, undefined);
      for (let i = 0; i < userFrames; i++) {
        yield userToolResultMessage(`tool-${i + 1}`, "ok");
      }
      yield modelUsageResult(cost, input, output);
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage(baseInput());
    expect(result.ok).toBe(true);
    expect(result.usage?.costUsd).toBeCloseTo(cost, 10);
    expect(result.usage?.models["claude-sonnet-4-5"]).toMatchObject({
      inputTokens: input,
      outputTokens: output,
      costUsd: cost,
    });
  });


  it("returns ok:false status:failure envelope when emit_stage_envelope is called with status=failure", async () => {
    queryImpl = async function* (options) {
      const emitTool = findTool(options, "emit_stage_envelope");
      await emitTool.handler(
        { status: "failure", summary: "could not complete", artifacts: [] },
        undefined,
      );
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage(baseInput());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("status: failure");
      expect(result.envelope?.summary).toBe("could not complete");
    }
  });

  it("returns ok:false when the turn ends without calling emit_stage_envelope", async () => {
    queryImpl = async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done talking" };
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage(baseInput());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("missing emit_stage_envelope");
  });

  it.each([
    { name: "no snapshot", snapshot: undefined },
    { name: "a snapshot", snapshot: { github: { command: "npx", args: ["-y", "pkg"] } } },
  ])("surfaces a thrown query() error as ok:false with the error message ($name), not as connect_failed", async ({ snapshot }) => {
    queryImpl = async function* () {
      throw new Error("subprocess spawn failed");
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage({ ...baseInput(), resolvedMcpServers: snapshot });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("subprocess spawn failed");
      expect(result.reason).not.toMatch(/connect_failed/i);
    }
  });


  it("openStage never waits — completes directly via next()", async () => {
    queryImpl = async function* (options) {
      const emitTool = findTool(options, "emit_stage_envelope");
      await emitTool.handler({ status: "success", summary: "ok", artifacts: [] }, undefined);
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const handle = adapter.openStage(baseInput());
    const event = await handle.next();
    expect(event.status).toBe("completed");
    await handle.close();
  });

  it("emits activity events via onActivity for tool calls and messages", async () => {
    queryImpl = async function* (options) {
      const emitTool = findTool(options, "emit_stage_envelope");
      yield {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Looking at the diff." },
            { type: "tool_use", id: "c1", name: "emit_stage_envelope", input: {} },
          ],
        },
        parent_tool_use_id: null,
      };
      const toolResult = await emitTool.handler(
        { status: "success", summary: "ok", artifacts: [] },
        undefined,
      );
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "c1",
              content: toolResult.content,
              is_error: toolResult.isError ?? false,
            },
          ],
        },
        parent_tool_use_id: null,
      };
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const events: string[] = [];
    await adapter.runStage({
      ...baseInput(),
      onActivity: (event) => events.push(event.event),
    });
    expect(events).toEqual([
      "agent_start",
      "turn_start",
      "message",
      "tool_start",
      "tool_end",
      "agent_end",
    ]);
  });

  it("emits tool_start/tool_end for mcp__github__list_issues via onActivity", async () => {
    queryImpl = async function* (options) {
      const emitTool = findTool(options, "emit_stage_envelope");
      yield {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "mcp-1",
              name: "mcp__github__list_issues",
              input: { owner: "acme", repo: "app" },
            },
          ],
        },
        parent_tool_use_id: null,
      };
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "mcp-1",
              content: '[{"number":1}]',
              is_error: false,
            },
          ],
        },
        parent_tool_use_id: null,
      };
      await emitTool.handler({ status: "success", summary: "ok", artifacts: [] }, undefined);
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const events: Array<{ event: string; toolName?: string }> = [];
    await adapter.runStage({
      ...baseInput(),
      onActivity: (event) => {
        events.push(
          event.event === "tool_start" || event.event === "tool_end"
            ? { event: event.event, toolName: event.toolName }
            : { event: event.event },
        );
      },
    });
    expect(events).toEqual([
      { event: "agent_start" },
      { event: "turn_start" },
      { event: "tool_start", toolName: "mcp__github__list_issues" },
      { event: "tool_end", toolName: "mcp__github__list_issues" },
      { event: "agent_end" },
    ]);
  });
});

describe("ClaudeAgentAdapter — bash-in-a-box toolAliases", () => {
  it("does not set toolAliases or register sandbox_bash when roots.containerName is undefined (default, unchanged behavior)", async () => {
    queryImpl = emptyStream;
    const { ClaudeAgentAdapter } = await import("../src/agent/claudeAdapter.js");
    const adapter = new ClaudeAgentAdapter();
    await adapter.runStage(baseInput());

    expect(lastQueryOptions?.toolAliases).toBeUndefined();
    expect(lastQueryOptions?.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
    const mcpServers = lastQueryOptions?.mcpServers as Record<
      string,
      { instance: { tools: MockToolDef[] } }
    >;
    const toolNames = mcpServers.stageflow.instance.tools.map((t) => t.name);
    expect(toolNames).not.toContain("sandbox_bash");
    expect(toolNames).not.toContain("sandbox_read");
    expect(toolNames).not.toContain("sandbox_write");
    expect(toolNames).not.toContain("sandbox_edit");
  });

  it("aliases Read, Write, Edit, and Bash onto sandbox tools when roots.containerName is set", async () => {
    queryImpl = emptyStream;
    const { ClaudeAgentAdapter } = await import("../src/agent/claudeAdapter.js");
    const adapter = new ClaudeAgentAdapter();
    const input = baseInput();
    await adapter.runStage({
      ...input,
      roots: { ...input.roots, containerName: "stageflow-run-1-review-1-abc" },
    });

    expect(lastQueryOptions?.toolAliases).toEqual({
      Bash: "mcp__stageflow__sandbox_bash",
      Read: "mcp__stageflow__sandbox_read",
      Write: "mcp__stageflow__sandbox_write",
      Edit: "mcp__stageflow__sandbox_edit",
    });
    expect(lastQueryOptions?.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
    const mcpServers = lastQueryOptions?.mcpServers as Record<
      string,
      { instance: { tools: MockToolDef[] } }
    >;
    const toolNames = mcpServers.stageflow.instance.tools.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "sandbox_bash",
        "sandbox_read",
        "sandbox_write",
        "sandbox_edit",
        "grep",
        "find",
        "ls",
      ]),
    );
    for (const name of ["grep", "find", "ls", "Grep", "Glob"]) {
      expect(lastQueryOptions?.tools).not.toContain(name);
    }
    for (const name of ["grep", "find", "ls"]) {
      expect(toolNames.filter((entry) => entry === name)).toHaveLength(1);
    }
  });

  it("offers grep, find, and ls pointed at the stage working tree when there is no sandbox", async () => {
    queryImpl = emptyStream;
    const cwd = await mkdtemp(path.join(tmpdir(), "sf-claude-search-host-"));
    await writeFile(path.join(cwd, "notes.txt"), "tree-needle\n");
    const adapter = await newAdapter();
    const input = baseInput();
    await adapter.runStage({ ...input, roots: { ...input.roots, cwd } });

    expect(lastQueryOptions?.cwd).toBe(cwd);
    expect(lastQueryOptions?.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
    for (const name of ["grep", "find", "ls", "Grep", "Glob"]) {
      expect(lastQueryOptions?.tools).not.toContain(name);
    }
    const grep = findTool(lastQueryOptions!, "grep");
    const found = await findTool(lastQueryOptions!, "find").handler({ pattern: "*.txt" }, {});
    const listed = await findTool(lastQueryOptions!, "ls").handler({}, {});
    const grepped = await grep.handler({ pattern: "tree-needle" }, {});
    expect(grepped.isError).toBeFalsy();
    expect((grepped.content[0] as { text: string }).text).toContain("notes.txt");
    expect((grepped.content[0] as { text: string }).text).toContain("tree-needle");
    expect((found.content[0] as { text: string }).text).toContain("notes.txt");
    expect((listed.content[0] as { text: string }).text).toContain("notes.txt");
    const outside = await grep.handler({ pattern: "root", path: "/etc/passwd" }, {});
    expect(outside.isError).toBe(true);
    expect((outside.content[0] as { text: string }).text).not.toContain("root:");

    await rm(cwd, { recursive: true, force: true });
  });
});

describe("ClaudeAgentAdapter — open change of approach", () => {
  const authorPrompt = "Fail closed if the source file is missing.";
  const missingFileStop =
    "If a file you were given is not in that folder, stop and say so. Do not create stand-in documents.";
  const changeApproach =
    "A rejected emit, a failed command, or a missing file ends that approach. Try another approach with the tools and inputs already given. Emit failure only when the stage can name a blocker none of those can get past. Do not create a stand-in for an input that could not be read.";
  const sandboxBashDescription =
    "Run a shell command inside this stage attempt's sandbox. The working directory is /workspace. The host filesystem is not mounted.";
  const notAddedByLevel = [
    "ask_operator",
    "send_message",
    "read_memory",
    "replace_memory",
    "add_memory_card",
    "update_memory_card",
    "read_memory_card",
    "search_memory_cards",
    "send_email",
    "reply_email",
  ];

  function registeredNames(options: Record<string, unknown>): string[] {
    const builtins = options.tools as string[];
    const servers = options.mcpServers as Record<string, { instance: { tools: MockToolDef[] } }>;
    const mcp = Object.entries(servers).flatMap(([server, entry]) =>
      entry.instance.tools.map((tool) => `${server}:${tool.name}`),
    );
    return [...builtins, ...mcp].sort();
  }

  async function userPrompts(): Promise<string[]> {
    const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
      mock: { calls: Array<[{ prompt: AsyncIterable<{ message: { content: string } }> }]> };
    };
    const texts: string[] = [];
    for (const [params] of queryMock.mock.calls) {
      for await (const message of params.prompt) texts.push(message.message.content);
    }
    return texts;
  }

  it("sends the change-approach instruction as host text and adds no tool", async () => {
    queryImpl = emptyStream;
    const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
      mockClear(): void;
    };
    queryMock.mockClear();
    const cwd = await mkdtemp(path.join(tmpdir(), "sf-claude-open-"));
    const marker = "PROJECT-INSTRUCTION-MUST-NOT-LOAD";
    await writeFile(path.join(cwd, "AGENTS.md"), marker);
    await writeFile(path.join(cwd, "CLAUDE.md"), marker);

    const sandboxed = (independence?: "strict" | "persistent" | "open") => ({
      ...baseInput({
        system_prompt: authorPrompt,
        ...(independence !== undefined ? { independence } : {}),
      }),
      roots: {
        ...buildStageRoots(cwd, "review"),
        containerName: "stageflow-run-review-1-abc",
        readonlyDir: "/sandbox/inputs",
      },
    });

    const adapter = await newAdapter();
    await adapter.runStage(sandboxed("persistent"));
    const persistentNames = registeredNames(lastQueryOptions!);
    for (const name of ["stageflow:grep", "stageflow:find", "stageflow:ls"]) {
      expect(persistentNames).toContain(name);
    }
    const persistentPrompt = (await userPrompts())[0];
    expect(persistentPrompt).toContain(missingFileStop);
    expect(persistentPrompt).not.toContain("ends that approach");
    expect(lastQueryOptions?.systemPrompt).toEqual({ type: "custom", prompt: authorPrompt });

    queryMock.mockClear();
    await adapter.runStage(sandboxed("strict"));
    const strictPrompt = (await userPrompts())[0];
    expect(strictPrompt).toContain(missingFileStop);
    expect(strictPrompt).not.toContain("ends that approach");
    expect(registeredNames(lastQueryOptions!)).toEqual(persistentNames);
    expect(lastQueryOptions?.systemPrompt).toEqual({ type: "custom", prompt: authorPrompt });

    queryMock.mockClear();
    await adapter.runStage(sandboxed("open"));
    const openPrompt = (await userPrompts())[0];
    expect(openPrompt).toContain(changeApproach);
    expect(openPrompt).not.toContain(missingFileStop);
    expect(openPrompt).not.toContain(marker);
    expect(lastQueryOptions?.systemPrompt).toEqual({ type: "custom", prompt: authorPrompt });
    expect(lastQueryOptions?.settingSources).toEqual([]);
    expect(registeredNames(lastQueryOptions!)).toEqual(persistentNames);
    for (const name of notAddedByLevel) {
      expect(persistentNames.join("\n")).not.toContain(name);
    }
    expect(Object.keys((lastQueryOptions?.mcpServers as object) ?? {})).toEqual(["stageflow"]);
    const bash = findTool(lastQueryOptions!, "sandbox_bash");
    expect(bash.description).toBe(sandboxBashDescription);
    expect(bash.description).not.toContain("If a file is missing, stop");
    expect(bash.description).not.toContain("stop and say so");

    await rm(cwd, { recursive: true, force: true });
  });
});

describe("ClaudeAgentAdapter — MCP connect-fail", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(tmpdir(), "sf-claude-adapter-mcp-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it.each([
    {
      name: "failed init status for a passed stdio server",
      status: "failed",
      server: { github: { command: "npx", args: ["-y", "pkg"] } } as Record<string, Record<string, unknown>>,
      serverName: "github",
    },
    {
      name: "needs-auth for a passed HTTP server",
      status: "needs-auth",
      server: { remote: { type: "http", url: "https://example.invalid/mcp" } } as Record<
        string,
        Record<string, unknown>
      >,
      serverName: "remote",
    },
    {
      name: "pending init status for a passed server",
      status: "pending",
      server: { github: { command: "npx", args: ["-y", "pkg"] } } as Record<string, Record<string, unknown>>,
      serverName: "github",
    },
  ])("$name fails the stage as connect_failed and interrupts before emit can win", async ({ status, server, serverName }) => {
    let emitHandlerRan = false;
    queryImpl = async function* (options) {
      yield initMessage(`session-${status}`, [{ name: serverName, status }]);
      const emitTool = findTool(options, "emit_stage_envelope");
      emitHandlerRan = true;
      await emitTool.handler({ status: "success", summary: "should not win", artifacts: [] }, undefined);
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage({ ...baseInput(), resolvedMcpServers: server });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/connect_failed|failed to connect/i);
      expect(result.reason).toContain(serverName);
    }
    expect(lastInterruptSpy).toHaveBeenCalled();
    expect(emitHandlerRan).toBe(false);
  });


  it("continues the turn when a passed server is connected and emit still succeeds", async () => {
    queryImpl = async function* (options) {
      yield initMessage("session-connected", [{ name: "github", status: "connected" }]);
      const emitTool = findTool(options, "emit_stage_envelope");
      await emitTool.handler({ status: "success", summary: "done with github", artifacts: [] }, undefined);
      yield userToolResultMessage("c1", "ok");
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage({
      ...baseInput(),
      resolvedMcpServers: { github: { command: "npx", args: ["-y", "pkg"] } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.envelope.summary).toBe("done with github");
  });

  it.each([
    { name: "no snapshot", snapshot: undefined },
    { name: "an empty resolvedMcpServers snapshot", snapshot: {} },
  ])("init mcp_servers: [] with $name does not connect_fail; missing emit still applies", async ({ snapshot }) => {
    queryImpl = async function* () {
      yield initMessage("session-empty");
      yield { type: "result", subtype: "success", is_error: false, result: "done talking" };
    };
    const adapter = await newAdapter();
    const result = await adapter.runStage({ ...baseInput(), resolvedMcpServers: snapshot });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("missing emit_stage_envelope");
      expect(result.reason).not.toMatch(/connect_failed/i);
    }
  });


  it("resume turn with a failed passed server is connect_failed and does not complete the parked prompt as success", async () => {
    queryImpl = async function* (options) {
      if (options.resume !== undefined) {
        yield initMessage("session-resume-connect-fail", [{ name: "github", status: "failed" }]);
        const emitTool = findTool(options, "emit_stage_envelope");
        await emitTool.handler(
          { status: "success", summary: "should not complete", artifacts: [] },
          undefined,
        );
        yield { type: "result", subtype: "success", is_error: false, result: "ok" };
        return;
      }
      yield initMessage("session-resume-connect-fail", [{ name: "github", status: "connected" }]);
      const askTool = findTool(options, "ask_operator");
      const result = await askTool.handler(
        { kind: "free_text", message: "Which env?", id: "q1" },
        undefined,
      );
      yield userToolResultMessage("c1", result.content);
    };
    const adapter = await newAdapter();
    const input: StageRunInput = {
      ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
      roots: buildStageRoots(workspaceDir, "review"),
      resolvedMcpServers: { github: { command: "npx", args: ["-y", "pkg"] } },
    };
    const handle = adapter.openStage(input);
    const waitEvent = await handle.next();
    expect(waitEvent.status).toBe("waiting_for_input");

    handle.deliverAnswer({ promptId: "q1", kind: "free_text", text: "staging" });
    const doneEvent = await handle.next();
    expect(doneEvent.status).toBe("completed");
    if (doneEvent.status === "completed") {
      expect(doneEvent.result.ok).toBe(false);
      if (!doneEvent.result.ok) {
        expect(doneEvent.result.reason).toMatch(/connect_failed|failed to connect/i);
        expect(doneEvent.result.reason).toMatch(/github/);
      }
    }
    expect(lastInterruptSpy).toHaveBeenCalled();
  });

  it("fails oauth_backend_unsupported before the model when a host-login server remains and keeps the stdio server", async () => {
    const prevKey = process.env[OAUTH_FILE_KEY_ENV];
    delete process.env[OAUTH_FILE_KEY_ENV];
    queryImpl = emptyStream;
    vi.mocked(query).mockClear();
    const adapter = await newAdapter();
    const input = {
      ...baseInput(),
      runId: "run-host-login",
      resolvedMcpServers: {
        factory: { url: "https://factory.example/mcp" },
        local: { command: "npx", args: ["-y", "pkg"] },
      },
    };
    freezeHostLoginServers(
      hostLoginAttemptKey({
        runId: input.runId,
        stageId: input.stage.id,
        attempt: input.roots.attempt,
      }),
      [{ name: "factory", url: "https://factory.example/mcp" }],
    );
    try {
      const result = await adapter.runStage(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("oauth_backend_unsupported");
      expect(query).not.toHaveBeenCalled();
      expect(input.resolvedMcpServers.local).toEqual({ command: "npx", args: ["-y", "pkg"] });
      expect(process.env[OAUTH_FILE_KEY_ENV]).toBeUndefined();
    } finally {
      resetFrozenHostLoginServersForTests();
      if (prevKey === undefined) delete process.env[OAUTH_FILE_KEY_ENV];
      else process.env[OAUTH_FILE_KEY_ENV] = prevKey;
    }
  });

  it.each([
    ["a header of its own", { url: "https://srv.example/mcp", headers: { "X-Api-Key": "sekret-value-1234" } }, "header x-api-key"],
    ["an Authorization header", { url: "https://srv.example/mcp", headers: { Authorization: "Bearer sekret-value-1234" } }, "header authorization"],
    ["a bearer token", { url: "https://srv.example/mcp", auth: "bearer", bearerTokenEnv: "SOME_TOKEN" }, "bearer token"],
    ["a sign-in", { url: "https://srv.example/mcp", auth: "oauth" }, "sign-in"],
    ["a token in the URL", { url: "https://srv.example/mcp?token=sekret-value-1234" }, "secret in its url"],
    ["userinfo in the URL", { url: "https://user:pw@srv.example/mcp" }, "secret in its url"],
  ])("refuses, before the model, a server with %s", async (_kind, entry, carried) => {
    queryImpl = emptyStream;
    vi.mocked(query).mockClear();
    const adapter = await newAdapter();
    const result = await adapter.runStage({ ...baseInput(), resolvedMcpServers: { srv: entry } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain(`MCP server "srv" carries a credential (${carried})`);
      expect(result.reason).not.toContain("sekret");
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("runs a server that carries no credential", async () => {
    queryImpl = emptyStream;
    vi.mocked(query).mockClear();
    const adapter = await newAdapter();
    await adapter.runStage({
      ...baseInput(),
      resolvedMcpServers: { open: { url: "https://srv.example/mcp?region=eu", headers: { Accept: "application/json" } } },
    });
    expect(query).toHaveBeenCalled();
  });

  it("fails before the model when a named allowlist applies to a worker server", async () => {
    queryImpl = emptyStream;
    vi.mocked(query).mockClear();
    const adapter = await newAdapter();
    const result = await adapter.runStage({
      ...baseInput(),
      stage: {
        ...baseInput().stage,
        mcp: ["local"],
        mcp_tools: { local: ["ping"] },
      },
      resolvedMcpServers: {
        local: { command: "npx", args: ["-y", "pkg"] },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("mcp_tool_allowlist_unsupported");
    expect(query).not.toHaveBeenCalled();
  });
});

describe("ClaudeAgentAdapter — HITL (ask_operator)", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(tmpdir(), "sf-claude-adapter-hitl-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });
  it.each([
    { name: "an explicit empty array", gate_kinds: [] as string[] },
    { name: "omitted", gate_kinds: undefined },
  ])("does not register ask_operator when gate_kinds is $name", async ({ gate_kinds }) => {
    queryImpl = async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    await adapter.runStage(baseInput({ gate_kinds: gate_kinds as [] }));
    expect(() => findTool(lastQueryOptions!, "ask_operator")).toThrow(/not registered/);
  });


  it("openStage → next() returns waiting_for_input when the model calls ask_operator, and calls interrupt()", async () => {
    queryImpl = async function* (options) {
      yield initMessage("session-abc");
      const askTool = findTool(options, "ask_operator");
      const result = await askTool.handler(
        { kind: "free_text", message: "Which env?" },
        undefined,
      );
      yield userToolResultMessage("c1", result.content);
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const adapter = await newAdapter();
    const input: StageRunInput = {
      ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
      roots: buildStageRoots(workspaceDir, "review"),
    };

    const handle = adapter.openStage(input);
    const event = await handle.next();
    expect(event.status).toBe("waiting_for_input");
    if (event.status === "waiting_for_input") {
      expect(event.request).toMatchObject({ kind: "free_text", message: "Which env?" });
    }
    expect(lastInterruptSpy).toHaveBeenCalled();
    await handle.close({ park: true });
  });


  it("deliverAnswer + next() resumes the same session and completes on emit_stage_envelope", async () => {
    let resumeSeen: string | undefined;
    queryImpl = async function* (options) {
      if (options.resume !== undefined) {
        resumeSeen = options.resume as string;
        const emitTool = findTool(options, "emit_stage_envelope");
        await emitTool.handler({ status: "success", summary: "resumed ok", artifacts: [] }, undefined);
        yield { type: "result", subtype: "success", is_error: false, result: "ok" };
        return;
      }
      yield initMessage("session-resume-1");
      const askTool = findTool(options, "ask_operator");
      const result = await askTool.handler(
        { kind: "free_text", message: "Which env?", id: "q1" },
        undefined,
      );
      yield userToolResultMessage("c1", result.content);
    };
    const adapter = await newAdapter();
    const input: StageRunInput = {
      ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
      roots: buildStageRoots(workspaceDir, "review"),
    };
    const handle = adapter.openStage(input);
    const waitEvent = await handle.next();
    expect(waitEvent.status).toBe("waiting_for_input");

    handle.deliverAnswer({ promptId: "q1", kind: "free_text", text: "staging" });
    const doneEvent = await handle.next();
    expect(doneEvent.status).toBe("completed");
    if (doneEvent.status === "completed") {
      expect(doneEvent.result.ok).toBe(true);
    }
    expect(resumeSeen).toBe("session-resume-1");
  });

  it("resume query() merges the snapshot and keeps isolation flags", async () => {
    const snapshot = { github: { command: "npx", args: ["-y", "pkg"] } };
    queryImpl = async function* (options) {
      if (options.resume !== undefined) {
        yield initMessage("session-resume-mcp", [{ name: "github", status: "connected" }]);
        const emitTool = findTool(options, "emit_stage_envelope");
        await emitTool.handler({ status: "success", summary: "resumed with mcp", artifacts: [] }, undefined);
        yield { type: "result", subtype: "success", is_error: false, result: "ok" };
        return;
      }
      yield initMessage("session-resume-mcp", [{ name: "github", status: "connected" }]);
      const askTool = findTool(options, "ask_operator");
      const result = await askTool.handler(
        { kind: "free_text", message: "Which env?", id: "q1" },
        undefined,
      );
      yield userToolResultMessage("c1", result.content);
    };
    const adapter = await newAdapter();
    const input: StageRunInput = {
      ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
      roots: buildStageRoots(workspaceDir, "review"),
      resolvedMcpServers: snapshot,
    };
    const handle = adapter.openStage(input);
    const waitEvent = await handle.next();
    expect(waitEvent.status).toBe("waiting_for_input");

    handle.deliverAnswer({ promptId: "q1", kind: "free_text", text: "staging" });
    const doneEvent = await handle.next();
    expect(doneEvent.status).toBe("completed");
    if (doneEvent.status === "completed") {
      expect(doneEvent.result.ok).toBe(true);
    }

    const mcpServers = lastQueryOptions?.mcpServers as Record<string, Record<string, unknown>>;
    expect(lastQueryOptions?.resume).toBe("session-resume-mcp");
    expect(lastQueryOptions?.strictMcpConfig).toBe(true);
    expect(lastQueryOptions?.settingSources).toEqual([]);
    expect(Object.keys(mcpServers)).toEqual(["stageflow", "github"]);
    expect(mcpServers.github.alwaysLoad).toBe(true);
    expect(snapshot.github).not.toHaveProperty("alwaysLoad");
  });

  it("resumes correctly from a fresh handle (new process) after park, via the persisted marker", async () => {
    queryImpl = async function* (options) {
      yield initMessage("session-cross-process");
      const askTool = findTool(options, "ask_operator");
      const result = await askTool.handler(
        { kind: "confirm", message: "Deploy now?", id: "q1" },
        undefined,
      );
      yield userToolResultMessage("c1", result.content);
    };
    const { ClaudeAgentAdapter } = await import("../src/agent/claudeAdapter.js");
    const firstAdapter = new ClaudeAgentAdapter();
    const input: StageRunInput = {
      ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
      roots: buildStageRoots(workspaceDir, "review"),
    };
    const firstHandle = firstAdapter.openStage(input);
    const waitEvent = await firstHandle.next();
    expect(waitEvent.status).toBe("waiting_for_input");
    await firstHandle.close({ park: true });

    // Simulate a brand-new process: fresh adapter, fresh handle, same input.
    queryImpl = async function* (options) {
      expect(options.resume).toBe("session-cross-process");
      const emitTool = findTool(options, "emit_stage_envelope");
      await emitTool.handler({ status: "success", summary: "deployed", artifacts: [] }, undefined);
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };
    const secondAdapter = new ClaudeAgentAdapter();
    const secondHandle = secondAdapter.openStage(input);
    const rediscovered = await secondHandle.next();
    expect(rediscovered.status).toBe("waiting_for_input");
    if (rediscovered.status === "waiting_for_input") {
      expect(rediscovered.request).toMatchObject({ kind: "confirm", message: "Deploy now?" });
    }

    secondHandle.deliverAnswer({ promptId: "q1", kind: "confirm", decision: "accept" });
    const finalEvent = await secondHandle.next();
    expect(finalEvent.status).toBe("completed");
    if (finalEvent.status === "completed") {
      expect(finalEvent.result.ok).toBe(true);
    }
  });

  it("deliverAnswer with a mismatched answer kind fails closed", async () => {
    queryImpl = async function* (options) {
      yield initMessage("session-mismatch");
      const askTool = findTool(options, "ask_operator");
      const result = await askTool.handler(
        { kind: "free_text", message: "Which env?", id: "q1" },
        undefined,
      );
      yield userToolResultMessage("c1", result.content);
    };
    const adapter = await newAdapter();
    const input: StageRunInput = {
      ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
      roots: buildStageRoots(workspaceDir, "review"),
    };
    const handle = adapter.openStage(input);
    await handle.next();
    handle.deliverAnswer({ promptId: "q1", kind: "confirm", decision: "accept" });
    const event = await handle.next();
    expect(event.status).toBe("completed");
    if (event.status === "completed") {
      expect(event.result.ok).toBe(false);
      if (!event.result.ok) expect(event.result.reason).toMatch(/invalid operator answer/);
    }
  });
});

describe("ClaudeAgentAdapter — never-let-it-go-dangling regression guard", () => {
  // Phase 0's spike found that a *blocking* ask_operator handler (Pi's own
  // mechanism) is exactly the shape that produces a dangling tool call once
  // a process dies — the orphaned `claude` subprocess self-corrupts the
  // pending call ~20s later with no human input. Phase 3's design avoids
  // this by construction: the handler must never await anything that only
  // resolves once an operator answers. This test fails if that ever
  // regresses — e.g. someone "fixes" ask_operator by reusing
  // tools/askOperator.ts's own blocking `execute` (which awaits
  // `requestWait`) instead of the adapter's non-blocking wrapper.
  it("ask_operator's handler resolves immediately — never awaits an external answer", async () => {
    const { buildStageflowMcpServer } = await import("../src/agent/claudeTools.js");
    const capture: { prompt?: unknown } = {};
    const server = buildStageflowMcpServer({
      capture: {},
      writeStageArtifact: { runWorkspaceDir: "/tmp/x", stageId: "s", attempt: 1 },
      askOperator: { capture },
    }) as unknown as { instance: { tools: MockToolDef[] } };
    const askTool = server.instance.tools.find((t) => t.name === "ask_operator");
    if (!askTool) throw new Error("ask_operator tool not registered");

    const TIMEOUT = Symbol("timeout");
    const race = await Promise.race([
      askTool.handler({ kind: "free_text", message: "Which env?" }, undefined),
      new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), 50)),
    ]);

    expect(race).not.toBe(TIMEOUT);
    expect(capture.prompt).toMatchObject({ kind: "free_text", message: "Which env?" });
  });

  it("close({park: true}) after waiting calls neither interrupt() again nor query() again", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-claude-adapter-guard-"));
    try {
      queryImpl = async function* (options) {
        yield initMessage("session-guard");
        const askTool = findTool(options, "ask_operator");
        const result = await askTool.handler({ kind: "confirm", message: "Proceed?" }, undefined);
        yield userToolResultMessage("c1", result.content);
      };
      const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
        mock: { calls: unknown[] };
      };
      const callsBefore = queryMock.mock.calls.length;

      const adapter = await newAdapter();
      const input: StageRunInput = {
        ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
        roots: buildStageRoots(dir, "review"),
      };
      const handle = adapter.openStage(input);
      await handle.next();
      const interruptCallsAtWait = lastInterruptSpy?.mock.calls.length ?? 0;

      await handle.close({ park: true });

      expect(queryMock.mock.calls.length).toBe(callsBefore + 1);
      expect(lastInterruptSpy?.mock.calls.length ?? 0).toBe(interruptCallsAtWait);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("clears the session marker when preflight fails on resume, not just on an invalid answer", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-claude-adapter-guard-"));
    try {
      queryImpl = async function* (options) {
        yield initMessage("session-preflight-fail");
        const askTool = findTool(options, "ask_operator");
        const result = await askTool.handler(
          { kind: "confirm", message: "Proceed?", id: "q1" },
          undefined,
        );
        yield userToolResultMessage("c1", result.content);
      };
      const adapter = await newAdapter();
      const input: StageRunInput = {
        ...baseInput({ gate_kinds: ["free_text", "confirm"] }),
        roots: buildStageRoots(dir, "review"),
      };
      const markerPath = claudeSessionMarkerPath(input);

      const handle = adapter.openStage(input);
      const waitEvent = await handle.next();
      expect(waitEvent.status).toBe("waiting_for_input");
      expect(existsSync(markerPath)).toBe(true);

      // Simulate preflight becoming invalid between the wait and the resume
      // (today only reachable this way — model/skill are otherwise static
      // across a handle's lifetime).
      input.stage.model = "openai/gpt-5";

      handle.deliverAnswer({ promptId: "q1", kind: "confirm", decision: "accept" });
      const doneEvent = await handle.next();
      expect(doneEvent.status).toBe("completed");
      if (doneEvent.status === "completed") {
        expect(doneEvent.result.ok).toBe(false);
      }
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ClaudeAgentAdapter — message-ordering invariant", () => {
  // runTurn's completion check fires on `message.type === "user"` once
  // emit_stage_envelope's (or ask_operator's) tool_result has landed. It
  // never inspected *which* tool_result that was, or whether it shares the
  // message with an unrelated tool's result — this test pins that down so
  // a future rewrite of the loop can't accidentally start caring about
  // position within the message.
  it("detects emit_stage_envelope's tool_result even sharing a message with an unrelated tool_result first", async () => {
    queryImpl = async function* (options) {
      const readToolCallId = "unrelated-1";
      const emitToolCallId = "emit-1";
      const emitTool = findTool(options, "emit_stage_envelope");

      yield {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: readToolCallId, name: "Read", input: { path: "x.ts" } },
            {
              type: "tool_use",
              id: emitToolCallId,
              name: "emit_stage_envelope",
              input: { status: "success", summary: "ok", artifacts: [] },
            },
          ],
        },
        parent_tool_use_id: null,
      };

      const emitResult = await emitTool.handler(
        { status: "success", summary: "ok", artifacts: [] },
        undefined,
      );

      // The unrelated tool's result lands FIRST in the same user message.
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: readToolCallId,
              content: "file contents here",
              is_error: false,
            },
            {
              type: "tool_result",
              tool_use_id: emitToolCallId,
              content: emitResult.content,
              is_error: emitResult.isError ?? false,
            },
          ],
        },
        parent_tool_use_id: null,
      };
    };

    const adapter = await newAdapter();
    const result = await adapter.runStage(baseInput());

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.envelope.summary).toBe("ok");
  });
});

describe("ClaudeAgentAdapter — turn ends without an envelope", () => {
  type Prompted = { resume?: string };

  /** Each query() call runs the next script and records which session it resumed. */
  function scriptTurns(scripts: Array<(options: Record<string, unknown>) => AsyncGenerator<unknown>>) {
    const calls: Prompted[] = [];
    queryImpl = (options) => {
      const script = scripts.shift() ?? noEmitTurn("session-r");
      calls.push({ resume: options.resume as string | undefined });
      return script(options);
    };
    return calls;
  }

  function noEmitTurn(sessionId: string) {
    return async function* () {
      yield initMessage(sessionId);
      yield { type: "result", subtype: "success", is_error: false, result: "I think we're done." };
    };
  }

  async function promptsSent(): Promise<string[]> {
    const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
      mock: { calls: Array<[{ prompt: AsyncIterable<{ message: { content: string } }> }]> };
    };
    const texts: string[] = [];
    for (const [params] of queryMock.mock.calls) {
      for await (const m of params.prompt) texts.push(m.message.content);
    }
    return texts;
  }

  let workspaceDir: string;
  const input = (stage: Partial<StageRunInput["stage"]> = {}): StageRunInput => ({
    ...baseInput(stage),
    roots: buildStageRoots(workspaceDir, "review"),
  });

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(tmpdir(), "sf-claude-adapter-remind-"));
    const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as { mockClear(): void };
    queryMock.mockClear();
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it("resumes the same session with a reminder and succeeds when the agent then emits", async () => {
    const calls = scriptTurns([
      noEmitTurn("session-a"),
      async function* (options) {
        yield initMessage("session-a");
        await findTool(options, "emit_stage_envelope").handler(
          { status: "success", summary: "emitted after reminder", artifacts: [] },
          undefined,
        );
        yield userToolResultMessage("emit-1", "ok");
      },
    ]);
    const activity: unknown[] = [];
    const result = await (await newAdapter()).runStage({
      ...input({ independence: "strict" }),
      onActivity: (e) => activity.push(e),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.envelope.summary).toBe("emitted after reminder");
    expect(activity).toContainEqual(
      expect.objectContaining({ event: "message", role: "user", text: expect.stringContaining("Reminder 1 of 2") }),
    );
    expect(calls.map((c) => c.resume)).toEqual([undefined, "session-a"]);
    const prompts = await promptsSent();
    expect(prompts[1]).toContain("Reminder 1 of 2");
  });

  it("uses the same continuation reminder for open", async () => {
    scriptTurns([
      noEmitTurn("session-open"),
      async function* (options) {
        yield initMessage("session-open");
        await findTool(options, "emit_stage_envelope").handler(
          { status: "success", summary: "done", artifacts: [] },
          undefined,
        );
        yield userToolResultMessage("emit-open", "ok");
      },
    ]);
    const result = await (await newAdapter()).runStage(input({ independence: "open" }));
    expect(result.ok).toBe(true);
    const prompts = await promptsSent();
    expect(prompts[1]).toContain("Keep working");
    expect(prompts[1]).not.toMatch(/Reminder \d+ of \d+/);
    expect(prompts[1]).not.toContain('status "failure"');
  });

  it("keeps working after a reminder turn uses a tool", async () => {
    scriptTurns([
      noEmitTurn("session-tool"),
      async function* () {
        yield initMessage("session-tool");
        yield {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
        };
        yield { type: "result", subtype: "success", is_error: false, result: "saw the file" };
      },
      async function* (options) {
        yield initMessage("session-tool");
        await findTool(options, "emit_stage_envelope").handler(
          { status: "success", summary: "done after tool", artifacts: [] },
          undefined,
        );
        yield userToolResultMessage("emit-tool", "ok");
      },
    ]);
    const result = await (await newAdapter()).runStage(input());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.envelope.summary).toBe("done after tool");
    const prompts = await promptsSent();
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("Keep working");
    expect(prompts[2]).toContain("Keep working");
    expect(prompts[2]).not.toContain('status "failure"');
  });

  it("keeps going with continuation text when the stage omits independence", async () => {
    const calls = scriptTurns(Array.from({ length: 25 }, () => noEmitTurn("session-persist")));
    const result = await (await newAdapter()).runStage(input());
    expect(result).toMatchObject({ ok: false, reason: "missing emit_stage_envelope" });
    expect(calls).toHaveLength(21);
    const prompts = await promptsSent();
    expect(prompts[1]).toContain("Keep working");
    expect(prompts[1]).not.toMatch(/Reminder \d+ of \d+/);
    expect(prompts[1]).not.toContain('status "failure"');
    expect(prompts.slice(1).every((prompt) => prompt.includes("Keep working"))).toBe(true);
  });

  it("fails with the leaked-tool provider error after the strict reminder budget", async () => {
    function leakedTurn(sessionId: string) {
      return async function* () {
        yield initMessage(sessionId);
        yield {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "<tool_call>emit_stage_envelope</tool_call>" }],
          },
        };
        yield { type: "result", subtype: "success", is_error: false, result: "wrote it out" };
      };
    }
    const calls = scriptTurns([
      leakedTurn("session-leak"),
      leakedTurn("session-leak"),
      leakedTurn("session-leak"),
    ]);
    const result = await (await newAdapter()).runStage(input({ independence: "strict" }));
    expect(result).toMatchObject({
      ok: false,
      reason: `provider error: ${LEAKED_TOOL_CALL_ERROR}`,
    });
    expect(calls).toHaveLength(3);
    const prompts = await promptsSent();
    expect(prompts[1]).toContain("plain text");
  });

  it("fails as missing emit after two unanswered reminders", async () => {
    const calls = scriptTurns([noEmitTurn("session-b"), noEmitTurn("session-b"), noEmitTurn("session-b")]);
    const result = await (await newAdapter()).runStage(input({ independence: "strict" }));
    expect(result).toMatchObject({ ok: false, reason: "missing emit_stage_envelope" });
    expect(calls).toHaveLength(3);
  });

  it("quotes a rejected emit in the reminder", async () => {
    scriptTurns([
      async function* (options) {
        yield initMessage("session-c");
        await findTool(options, "emit_stage_envelope").handler({ status: "success" }, undefined);
        yield { type: "result", subtype: "success", is_error: false, result: "gave up" };
      },
    ]);
    await (await newAdapter()).runStage(input());
    const prompts = await promptsSent();
    expect(prompts[1]).toMatch(/was rejected: /);
  });

  it("reports an API error as a provider error, without reminders", async () => {
    const calls = scriptTurns([
      async function* () {
        yield initMessage("session-d");
        yield {
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 401,
          result: "Invalid API key · Please run /login",
        };
      },
    ]);
    const result = await (await newAdapter()).runStage(input());
    expect(result).toMatchObject({
      ok: false,
      reason: "provider error: Invalid API key · Please run /login (HTTP 401)",
    });
    expect(calls).toHaveLength(1);
  });

  it("reports an execution error result as a provider error", async () => {
    scriptTurns([
      async function* () {
        yield initMessage("session-e");
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["stream closed"] };
      },
    ]);
    const result = await (await newAdapter()).runStage(input());
    expect(result).toMatchObject({ ok: false, reason: "provider error: stream closed" });
  });

  it("does not remind when no session id was seen", async () => {
    const calls = scriptTurns([
      async function* () {
        yield { type: "result", subtype: "success", is_error: false, result: "done talking" };
      },
    ]);
    const result = await (await newAdapter()).runStage(input());
    expect(result).toMatchObject({ ok: false, reason: "missing emit_stage_envelope" });
    expect(calls).toHaveLength(1);
  });

  it("parks normally when a reminder turn asks the operator", async () => {
    scriptTurns([
      noEmitTurn("session-f"),
      async function* (options) {
        yield initMessage("session-f");
        await findTool(options, "ask_operator").handler(
          { kind: "confirm", message: "Proceed?" },
          undefined,
        );
        yield userToolResultMessage("ask-1", "waiting");
      },
    ]);
    const adapter = await newAdapter();
    const handle = adapter.openStage(input({ gate_kinds: ["confirm"] }));
    const event = await handle.next();
    expect(event.status).toBe("waiting_for_input");
    await handle.close();
  });
});

describe("checkout context AGENTS.md", () => {
  const authorPrompt = "Fail closed if the source file is missing.";
  const wins = "The stage assignment wins where it conflicts with the file.";
  const checkoutMarker = "CHECKOUT-AGENTS-RULE";
  const parentMarker = "PARENT-AGENTS-RULE";
  const claudeMarker = "CLAUDE-MD-MUST-STAY-OUT";
  const piMarker = "PI-APPEND-MUST-STAY-OUT";
  const runMarker = "RUN-WS-AGENTS-MUST-STAY-OUT";

  async function userPrompts(): Promise<string[]> {
    const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
      mock: { calls: Array<[{ prompt: AsyncIterable<{ message: { content: string } }> }]> };
    };
    const texts: string[] = [];
    for (const [params] of queryMock.mock.calls) {
      for await (const message of params.prompt) texts.push(message.message.content);
    }
    return texts;
  }

  async function plant(checkoutAgents: string | undefined) {
    const parent = await mkdtemp(path.join(tmpdir(), "sf-claude-checkout-ctx-"));
    const checkout = path.join(parent, "checkout");
    const runWs = path.join(parent, "run");
    await mkdir(checkout, { recursive: true });
    await mkdir(runWs, { recursive: true });
    await writeFile(path.join(parent, "AGENTS.md"), parentMarker);
    await writeFile(path.join(runWs, "AGENTS.md"), runMarker);
    await writeFile(path.join(checkout, "CLAUDE.md"), claudeMarker);
    await mkdir(path.join(checkout, ".pi"), { recursive: true });
    await writeFile(path.join(checkout, ".pi", "APPEND_SYSTEM.md"), piMarker);
    if (checkoutAgents !== undefined) {
      await writeFile(path.join(checkout, "AGENTS.md"), checkoutAgents);
    }
    return { parent, checkout, runWs };
  }

  function inputFor(
    runWs: string,
    checkout: string | undefined,
    independence: "strict" | "persistent" | "open" | undefined,
    checkoutContext: boolean,
  ): StageRunInput {
    return {
      ...baseInput({
        system_prompt: authorPrompt,
        ...(independence !== undefined ? { independence } : {}),
        ...(checkoutContext ? { checkout_context: true } : {}),
      }),
      roots: checkout !== undefined ? buildStageRoots(runWs, "review", checkout) : buildStageRoots(runWs, "review"),
    };
  }

  beforeEach(() => {
    queryImpl = emptyStream;
  });

  afterEach(async () => {
    const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
      mockClear(): void;
    };
    queryMock.mockClear();
  });

  it("includes the checkout file for every independence level and leaves the author prompt intact", async () => {
    const { checkout, runWs } = await plant(`${checkoutMarker}\nUse the repo style.`);
    const adapter = await newAdapter();
    for (const independence of ["strict", "persistent", "open", undefined] as const) {
      const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
        mockClear(): void;
      };
      queryMock.mockClear();
      const stageInput = inputFor(runWs, checkout, independence, true);
      await adapter.runStage(stageInput);
      const prompt = (await userPrompts())[0] ?? "";
      expect(prompt).toContain(checkoutMarker);
      expect(prompt).toContain(wins);
      expect(prompt).not.toContain(parentMarker);
      expect(prompt).not.toContain(claudeMarker);
      expect(prompt).not.toContain(piMarker);
      expect(prompt).not.toContain(runMarker);
      expect(stageInput.stage.system_prompt).toBe(authorPrompt);
      expect(lastQueryOptions?.systemPrompt).toEqual({ type: "custom", prompt: authorPrompt });
      expect(lastQueryOptions?.settingSources).toEqual([]);
    }
  });

  it("loads nothing when the flag is off, at every independence level", async () => {
    const { checkout, runWs } = await plant(checkoutMarker);
    const adapter = await newAdapter();
    for (const independence of ["strict", "persistent", "open", undefined] as const) {
      const queryMock = (await import("@anthropic-ai/claude-agent-sdk")).query as unknown as {
        mockClear(): void;
      };
      queryMock.mockClear();
      const stageInput = inputFor(runWs, checkout, independence, false);
      await adapter.runStage(stageInput);
      const prompt = (await userPrompts())[0] ?? "";
      expect(prompt).not.toContain(checkoutMarker);
      expect(prompt).not.toContain(wins);
      expect(prompt).not.toContain(parentMarker);
      expect(stageInput.stage.system_prompt).toBe(authorPrompt);
      expect(lastQueryOptions?.systemPrompt).toEqual({ type: "custom", prompt: authorPrompt });
      expect(lastQueryOptions?.settingSources).toEqual([]);
    }
  });

  it("starts with no extra context when the checkout has no AGENTS.md", async () => {
    const { checkout, runWs } = await plant(undefined);
    const adapter = await newAdapter();
    const stageInput = inputFor(runWs, checkout, "open", true);
    const result = await adapter.runStage(stageInput);
    const prompt = (await userPrompts())[0] ?? "";
    expect(prompt).not.toContain(wins);
    expect(prompt).not.toContain(parentMarker);
    expect(lastQueryOptions?.systemPrompt).toEqual({ type: "custom", prompt: authorPrompt });
    expect(lastQueryOptions?.settingSources).toEqual([]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).not.toMatch(/AGENTS\.md/);
  });

  it("does not read AGENTS.md from the run workspace when the stage has no checkout", async () => {
    const { runWs } = await plant(checkoutMarker);
    const adapter = await newAdapter();
    await adapter.runStage(inputFor(runWs, undefined, "persistent", true));
    const prompt = (await userPrompts())[0] ?? "";
    expect(prompt).not.toContain(checkoutMarker);
    expect(prompt).not.toContain(runMarker);
    expect(prompt).not.toContain(parentMarker);
    expect(prompt).not.toContain(wins);
    expect(lastQueryOptions?.settingSources).toEqual([]);
  });
});
