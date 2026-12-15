import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAGE_TIMEOUT_REASON_PREFIX } from "../src/agent/stageTimeout.js";
import type { StageRunInput } from "../src/agent/port.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";

type MockToolDef = {
  name: string;
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

let queryImpl: (options: Record<string, unknown>) => AsyncGenerator<unknown>;

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, _description: string, _schema: unknown, handler: MockToolDef["handler"]) => ({
    name,
    handler,
  }),
  createSdkMcpServer: (opts: { name: string; tools: MockToolDef[] }) => ({
    type: "sdk",
    name: opts.name,
    instance: { tools: opts.tools },
  }),
  query: vi.fn((params: { options: Record<string, unknown> }) => {
    const generator = queryImpl(params.options) as AsyncGenerator<unknown> & {
      interrupt?: () => Promise<void>;
    };
    generator.interrupt = async () => {};
    return generator;
  }),
}));

function stageInput(timeoutMs?: number): StageRunInput {
  return {
    owner: LOCAL_OWNER,
    roots: buildStageRoots("/tmp/claude-stage-timeout-ws", "work"),
    stage: {
      id: "work",
      system_prompt: "Work.",
      model: "anthropic/claude-sonnet-4-5",
      gate_kinds: [],
    },
    task: { id: "t1", goal: "long work" },
    priorEnvelope: null,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function emitTool(options: Record<string, unknown>): MockToolDef {
  const servers = options.mcpServers as Record<string, { instance: { tools: MockToolDef[] } }>;
  const found = servers.stageflow!.instance.tools.find((t) => t.name === "emit_stage_envelope");
  if (!found) throw new Error("emit_stage_envelope not registered");
  return found;
}

async function newAdapter() {
  const { ClaudeAgentAdapter } = await import("../src/agent/claudeAdapter.js");
  return new ClaudeAgentAdapter();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Claude stage timeout", () => {
  it("never aborts a stage without timeoutMs, however long it runs", async () => {
    let aborted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    queryImpl = async function* (options) {
      (options.abortController as AbortController).signal.addEventListener("abort", () => {
        aborted = true;
      });
      started();
      await gate;
      await emitTool(options).handler({ status: "success", summary: "done", artifacts: [] }, undefined);
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    };

    const run = (await newAdapter()).runStage(stageInput());
    await running;
    await vi.advanceTimersByTimeAsync(100 * 60 * 60 * 1000);
    expect(aborted).toBe(false);

    release();
    const result = await run;
    expect(aborted).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("fails with the timeout reason when timeoutMs elapses", async () => {
    queryImpl = async function* (options) {
      const signal = (options.abortController as AbortController).signal;
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
      yield undefined;
    };

    const run = (await newAdapter()).runStage(stageInput(5000));
    let settled = false;
    void run.finally(() => {
      settled = true;
    });
    while (!settled) {
      await vi.advanceTimersByTimeAsync(5000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const result = await run;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(`${STAGE_TIMEOUT_REASON_PREFIX}5000ms`);
    }
  });
});
