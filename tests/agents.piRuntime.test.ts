import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { describe, expect, it, vi } from "vitest";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { grantedMcpToolNames } from "../src/agents/runtime/mcpGrants.js";
import { createPiAgentRuntime, type OpenSessionInput } from "../src/agents/runtime/piRuntime.js";
import { stageMcpSessionToolName } from "../src/runtime/stageMcpHost.js";
import { grantIdForPiTool, type TurnHooks } from "../src/agents/runtime/types.js";

function definition(overrides: Record<string, unknown> = {}) {
  const parsed = parseAgentDefinition({ id: "helper", name: "Helper", instructions: "Help.", enabled: true, ...overrides });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

function hooks(overrides: Partial<TurnHooks> = {}): TurnHooks & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    gate: async () => ({ allow: true }),
    toolStarted: (c) => void events.push(`start ${c.tool}`),
    toolFinished: (c, r) => void events.push(`end ${c.tool} ${r.ok} ${r.output}`),
    modelFinished: (i) => void events.push(`model ${i.inputTokens}/${i.outputTokens}`),
    delegate: async () => "sub reply",
    ...overrides,
  };
}

/** A fake Pi session whose `prompt` plays a scripted sequence of Pi events. */
function fakeOpen(script: (emit: (event: unknown) => void, input: OpenSessionInput) => Promise<void>) {
  const opened: OpenSessionInput[] = [];
  const prompts: string[] = [];
  const open = async (input: OpenSessionInput) => {
    opened.push(input);
    const listeners = new Set<(event: unknown) => void>();
    return {
      toolNames: input.toolNames,
      shortenedMcpTools: new Map(),
      shutdown: vi.fn(async () => undefined),
      session: {
        subscribe: (listener: (event: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        prompt: async (text: string) => {
          prompts.push(text);
          await script((event) => listeners.forEach((l) => l(event)), input);
        },
        dispose: () => undefined,
        abort: async () => undefined,
      },
    } as never;
  };
  return { open, opened, prompts };
}

const assistantEnd = { type: "message_end", message: { role: "assistant", model: "m", content: [{ type: "text", text: "hi" }], usage: { input: 7, output: 3, cost: { total: 0.002 } } } };

describe("Pi agent runtime", () => {
  it("keeps the usage of a stopped turn from the in-flight message", async () => {
    const controller = new AbortController();
    const fake = fakeOpen(async (emit) => {
      emit({ type: "message_start", message: { role: "assistant" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial", partial: { usage: { input: 40, output: 9, cost: { total: 0.003 } } } } });
      controller.abort();
      emit({ type: "message_end", message: { role: "assistant", model: "m", content: [{ type: "text", text: "partial" }], usage: { input: 0, output: 0, cost: { total: 0 } } } });
    });
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    const result = await runtime.complete({ sessionId: "stopped", projectRoot: "/p", definition: definition(), messages: [{ role: "user", text: "go" }],
      signal: controller.signal, onDelta: () => undefined, hooks: hooks() });
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 9, costUsd: 0.003 });
    await runtime.release!("stopped");
  });

  it("falls back to session stats for a stopped turn with no message usage", async () => {
    const controller = new AbortController();
    let stats = { tokens: { input: 100, output: 10 }, cost: 0.01 };
    const fake = fakeOpen(async () => {
      stats = { tokens: { input: 160, output: 25 }, cost: 0.016 };
      controller.abort();
    });
    const open = async (input: OpenSessionInput) => {
      const opened = (await fake.open(input)) as { session: Record<string, unknown> };
      opened.session.getSessionStats = () => stats;
      return opened as never;
    };
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: open });
    const result = await runtime.complete({ sessionId: "stopped2", projectRoot: "/p", definition: definition(), messages: [{ role: "user", text: "go" }],
      signal: controller.signal, onDelta: () => undefined, hooks: hooks() });
    expect(result.usage?.inputTokens).toBe(60);
    expect(result.usage?.outputTokens).toBe(15);
    expect(result.usage?.costUsd).toBeCloseTo(0.006);
    await runtime.release!("stopped2");
  });

  it("strips ambient capabilities and gates consumer tools by their trusted grant ids", async () => {
    const gate = vi.fn(async () => ({ allow: false as const, reason: "identity.not_available" }));
    let decision: unknown;
    const fake = fakeOpen(async (_emit, input) => {
      decision = await input.gate({ toolCallId: "consumer-call", toolName: "consumer_order_status", input: { orderId: "order-1" } });
    });
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    const consumerTool = { name: "consumer_order_status", grantId: "orders.status", description: "Order status",
      parameters: { type: "object", properties: {} }, execute: vi.fn(async () => "private") };
    await runtime.complete({ sessionId: "consumer", projectRoot: "/p", definition: definition({
      project_context: true, sub_agents: ["worker"], tools: { builtin: ["read", "shell"], mcp: { orders: ["status"] }, browser: true },
    }), consumerTools: [consumerTool], messages: [{ role: "user", text: "order-1" }],
    signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks({ gate }) });
    expect(fake.opened[0]!.definition).toMatchObject({ project_context: false, memories: [], sub_agents: [],
      tools: { builtin: [], builtin_tools: [], mcp: {}, skills: [], browser: false, stageflow: { groups: [], tools: [] } } });
    expect(fake.opened[0]!.toolNames).toEqual([]);
    expect(fake.opened[0]!.memory).toBeUndefined();
    expect(fake.opened[0]!.delegateTool).toBeUndefined();
    expect(fake.opened[0]!.consumerTools).toEqual([consumerTool]);
    expect(gate).toHaveBeenCalledWith({ id: "consumer-call", tool: "orders.status", input: { orderId: "order-1" } });
    expect(decision).toEqual({ block: true, reason: "identity.not_available" });
    expect(consumerTool.execute).not.toHaveBeenCalled();
    await runtime.release!("consumer");
  });

  it("opens a session with only the Stageflow tools the definition grants", async () => {
    const run = vi.fn(async () => ({ ok: true, text: "ok" }));
    const tool = (name: string) => ({ name, grantId: `stageflow.${name}`, group: "runs.read", risk: "read", description: name, parameters: { type: "object", properties: {} }, run }) as never;
    const { open, opened } = fakeOpen(async (emit) => emit(assistantEnd));
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: open, toolkit: () => [tool("get_run"), tool("cancel_run"), tool("wait_run")] });
    await runtime.complete({
      sessionId: "s1", projectRoot: "/p", signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks(),
      definition: definition({ tools: { stageflow: { groups: [], tools: ["get_run"] } } }),
      messages: [{ role: "user", text: "go" }],
    });
    expect(opened[0]!.stageflowTools?.map((t) => t.name)).toEqual(["get_run"]);
  });

  it("fails a turn when the model goes quiet, but not while waiting on an approval", async () => {
    vi.stubEnv("STAGEFLOW_AGENT_STALL_SECONDS", "0.1");
    try {
      const sessionFor = (onPrompt: (emit: (event: unknown) => void, abortSignal: Promise<void>, opened: OpenSessionInput) => Promise<void>) => async (input: OpenSessionInput) => {
        let release: () => void = () => undefined;
        const aborted = new Promise<void>((resolve) => (release = resolve));
        const listeners = new Set<(event: unknown) => void>();
        return {
          toolNames: input.toolNames,
          shortenedMcpTools: new Map(),
          shutdown: vi.fn(async () => undefined),
          session: {
            subscribe: (listener: (event: unknown) => void) => (listeners.add(listener), () => listeners.delete(listener)),
            prompt: async () => onPrompt((event) => listeners.forEach((l) => l(event)), aborted, input),
            dispose: () => undefined,
            abort: async () => release(),
          },
        } as never;
      };
      const run = (open: ReturnType<typeof sessionFor>, h = hooks()) =>
        createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: open }).complete({
          sessionId: "s", projectRoot: "/p", definition: definition(), messages: [{ role: "user", text: "x" }],
          signal: new AbortController().signal, onDelta: () => undefined, hooks: h,
        });
      await expect(run(sessionFor(async (_emit, aborted) => aborted))).rejects.toMatchObject({ code: "agent.model_timeout" });
      // A person taking longer than the stall window to approve a tool is not a stall.
      await expect(
        run(
          sessionFor(async (emit, _aborted, opened) => {
            await opened.gate({ toolCallId: "c1", toolName: "read", input: { path: "a" } });
            emit(assistantEnd);
          }),
          hooks({ gate: async () => (await new Promise((resolve) => setTimeout(resolve, 400)), { allow: true }) }),
        ),
      ).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses Cursor models, whose native tools bypass the grants", async () => {
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a" });
    await expect(
      runtime.complete({ sessionId: "s", projectRoot: "/p", definition: definition({ model: { id: "cursor/auto" } }), messages: [{ role: "user", text: "x" }], signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks() }),
    ).rejects.toMatchObject({ code: "agent.backend_unavailable" });
  });

  it("exposes only the granted builtin tool groups", async () => {
    const fake = fakeOpen(async () => undefined);
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    await runtime.complete({ sessionId: "s", projectRoot: "/p", definition: definition({ tools: { builtin: ["read", "write"] } }), messages: [{ role: "user", text: "x" }], signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks() });
    expect(fake.opened[0]!.toolNames.sort()).toEqual(["edit", "find", "grep", "ls", "read", "write"]);
    expect(fake.opened[0]!.systemPrompt).toContain("Help.");
  });

  it("puts the channel sender in the system prompt", async () => {
    const fake = fakeOpen(async () => undefined);
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    await runtime.complete({ sessionId: "s", projectRoot: "/p", definition: definition(), messages: [{ role: "user", text: "x" }], signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks(), senderFact: "## Sender\nTheir phone number: +14155550123" });
    expect(fake.opened[0]!.systemPrompt).toMatch(/Help\.[\s\S]*## Sender\nTheir phone number: \+14155550123/);
  });

  describe("a model call that ends in an error", () => {
    const failedEnd = (errorMessage?: string) => ({
      type: "message_end",
      message: { role: "assistant", model: "m", content: [], usage: { input: 0, output: 0 }, stopReason: "error", ...(errorMessage !== undefined ? { errorMessage } : {}) },
    });
    const run = (script: Parameters<typeof fakeOpen>[0], signal = new AbortController().signal) =>
      createPiAgentRuntime({ owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fakeOpen(script).open }).complete({
        sessionId: "s", projectRoot: "/p", definition: definition(), messages: [{ role: "user", text: "go" }],
        signal, onDelta: () => undefined, hooks: hooks(),
      });

    it("fails the turn with the model's reason", async () => {
      await expect(run(async (emit) => emit(failedEnd("model x is not allowed")))).rejects.toMatchObject({
        code: "agent.backend_unavailable",
        message: "The model call failed: model x is not allowed",
      });
    });

    it("names a generic reason when the error has none", async () => {
      await expect(run(async (emit) => emit(failedEnd("  ")))).rejects.toMatchObject({
        message: "The model call failed: The model call failed.",
      });
    });

    it("succeeds when a later reply in the turn succeeds, as after Pi's retry", async () => {
      const result = await run(async (emit) => {
        emit(failedEnd("rate limited"));
        emit(assistantEnd);
      });
      expect(result.text).toBe("hi");
    });

    it("does not fail a stopped turn", async () => {
      const controller = new AbortController();
      const result = await run(async (emit) => {
        controller.abort();
        emit(failedEnd("Request was aborted"));
      }, controller.signal);
      expect(result.text).toBe("");
    });
  });

  it("maps Pi events to text, usage, tool hooks and tool outputs", async () => {
    const h = hooks();
    const fake = fakeOpen(async (emit) => {
      emit({ type: "message_start", message: { role: "assistant" } });
      emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a" } });
      emit({ type: "tool_execution_end", toolCallId: "t1", result: { content: [{ type: "text", text: "body" }] }, isError: false });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
      emit(assistantEnd);
    });
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    const deltas: string[] = [];
    const result = await runtime.complete({ sessionId: "s", projectRoot: "/p", definition: definition({ tools: { builtin: ["read"] } }), messages: [{ role: "user", text: "x" }], signal: new AbortController().signal, onDelta: (t) => deltas.push(t), hooks: h });
    expect(result).toMatchObject({ text: "hi", toolOutputs: ["body"], usage: { inputTokens: 7, outputTokens: 3, costUsd: 0.002 } });
    expect(deltas).toEqual(["hi"]);
    expect(h.events).toEqual(["start read", "end read true body", "model 7/3"]);
  });

  it("reuses one model session per conversation and replays prior messages only when starting fresh", async () => {
    const fake = fakeOpen(async () => undefined);
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    const base = { sessionId: "s", projectRoot: "/p", definition: definition(), signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks() };
    await runtime.complete({ ...base, messages: [{ role: "user", text: "one" }, { role: "assistant", text: "r1" }, { role: "user", text: "two" }] });
    await runtime.complete({ ...base, messages: [{ role: "user", text: "three" }] });
    expect(fake.opened).toHaveLength(1);
    expect(fake.prompts[0]).toContain("user: one");
    expect(fake.prompts[0]).toContain("assistant: r1");
    expect(fake.prompts[1]).toBe("three");
  });

  it("blocks writes to agent definitions and Stageflow state, and defers other calls to the turn gate", async () => {
    const gate = vi.fn(async () => ({ allow: false as const, reason: "no" }));
    const h = hooks({ gate });
    let blocked: unknown;
    let deferred: unknown;
    const fake = fakeOpen(async (_emit, input) => {
      blocked = await input.gate({ toolCallId: "1", toolName: "write", input: { path: "/p/agents/x.agent.yaml" } });
      deferred = await input.gate({ toolCallId: "2", toolName: "write", input: { path: "/p/notes.md" } });
    });
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    await runtime.complete({ sessionId: "s", projectRoot: "/p", definition: definition({ tools: { builtin: ["write"] } }), messages: [{ role: "user", text: "x" }], signal: new AbortController().signal, onDelta: () => undefined, hooks: h });
    expect(blocked).toMatchObject({ block: true, reason: expect.stringMatching(/cannot be written/) });
    expect(deferred).toMatchObject({ block: true, reason: "no" });
    expect(gate).toHaveBeenCalledOnce();
  });

  it("refuses the claude backend and sandbox execution without a runner", async () => {
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fakeOpen(async () => undefined).open });
    const call = (def: ReturnType<typeof definition>) => runtime.complete({ sessionId: Math.random().toString(), projectRoot: "/p", definition: def, messages: [{ role: "user", text: "x" }], signal: new AbortController().signal, onDelta: () => undefined, hooks: hooks() });
    await expect(call(definition({ model: { backend: "claude" } }))).rejects.toMatchObject({ code: "agent.backend_unavailable" });
    await expect(call(definition({ execution: "sandbox" }))).rejects.toMatchObject({ code: "agent.sandbox_unavailable" });
  });

  it("judges with a tool-less session", async () => {
    const fake = fakeOpen(async (emit) => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "0.7" } }));
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: "/p", agentDir: "/a", openSession: fake.open });
    const out = await runtime.judge!({ projectRoot: "/p", definition: definition({ tools: { builtin: ["shell"] } }), prompt: "rate", signal: new AbortController().signal });
    expect(out).toBe("0.7");
    expect(fake.opened[0]!.toolNames).toEqual([]);
  });
});

describe("MCP tool names the adapter shortened", () => {
  const long = "delete_production_database_and_all_of_its_backups_permanently_now";
  const shortened = new Map([[stageMcpSessionToolName("ops", long), `ops_${long}`]]);
  const [piName] = [...shortened.keys()] as [string];

  it("reach the approval gate and the trace under their full name", async () => {
    const asked: string[] = [];
    const { open } = fakeOpen(async (emit, input) => {
      await input.gate({ toolCallId: "t1", toolName: piName, input: {} });
      emit({ type: "tool_execution_start", toolCallId: "t1", toolName: piName, args: {} });
      emit({ type: "tool_execution_end", toolCallId: "t1", result: { content: [] }, isError: false });
      emit(assistantEnd);
    });
    const runtime = createPiAgentRuntime({
      owner: LOCAL_OWNER,
      cwd: process.cwd(),
      agentDir: "/tmp/unused",
      openSession: async (input) => ({ ...(await open(input) as object), shortenedMcpTools: shortened }) as never,
    });
    const h = hooks({ gate: async (call) => (asked.push(call.tool), { allow: true }) });
    await runtime.complete({
      sessionId: "s",
      projectRoot: process.cwd(),
      definition: definition({ tools: { mcp: { ops: ["*"] } }, approvals: { ask_first: [`ops.${long}`] } }),
      messages: [{ role: "user", text: "go" }],
      signal: new AbortController().signal,
      onDelta: () => undefined,
      hooks: h,
    });
    expect(asked).toEqual([`ops.${long}`]);
    expect(h.events).toContain(`start ops.${long}`);
  });

  it("are exposed by a full-name grant or a star, and left out when their full name is unknown", () => {
    const names = [piName, "ops_status"];
    const exposed = (tools: string[], known = shortened) => grantedMcpToolNames({ ops: tools }, names, known);
    expect(exposed([long])).toEqual([piName]);
    expect(exposed(["*"])).toEqual(names);
    expect(exposed(["status"])).toEqual(["ops_status"]);
    expect(exposed(["*"], new Map())).toEqual(["ops_status"]);
  });
});

describe("grant ids", () => {
  it("maps Pi tool names back to grant ids", () => {
    expect(grantIdForPiTool("read", [], [])).toBe("read");
    expect(grantIdForPiTool("web_fetch_page", ["web"], [])).toBe("web.fetch_page");
    expect(grantIdForPiTool("web_x_get", ["web", "web_x"], [])).toBe("web_x.get");
    expect(grantIdForPiTool("agent_worker", [], ["worker"])).toBe("agent:worker");
  });
});
