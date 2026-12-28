import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import type { StageRunInput } from "../src/agent/port.js";
import {
  STAGE_STALL_REASON_PREFIX,
  STAGE_TIMEOUT_REASON_PREFIX,
  isStageTimeoutReason,
  stageStallReason,
} from "../src/agent/stageTimeout.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";

const piSdkMocks = vi.hoisted(() => ({ createAgentSession: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: piSdkMocks.createAgentSession };
});

type Tool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };
type SessionListener = (event: unknown) => void;

function scriptSession(
  onPrompt: (tools: Tool[], messages: unknown[], emit: SessionListener) => Promise<void>,
) {
  const abort = vi.fn(async () => {});
  const listeners = new Set<SessionListener>();
  const emit: SessionListener = (event) => {
    for (const listener of listeners) listener(event);
  };
  piSdkMocks.createAgentSession.mockImplementation(async (options: { customTools?: Tool[] }) => {
    const messages: unknown[] = [];
    const tools = options?.customTools ?? [];
    return {
      session: {
        bindExtensions: async () => {},
        setModel: async () => {},
        setThinkingLevel: () => {},
        async prompt(text: string) {
          messages.push({ role: "user", content: text });
          await onPrompt(tools, messages, emit);
        },
        get messages() {
          return messages;
        },
        abort,
        dispose: () => {},
        subscribe: (listener: SessionListener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        agent: { state: { messages }, continue: async () => {} },
      },
    };
  });
  return { abort, emit };
}

const tempDirs: string[] = [];

async function stageInput(options?: { timeoutMs?: number; stallTimeoutMs?: number }): Promise<StageRunInput> {
  const runWs = await mkdtemp(path.join(tmpdir(), "sf-pi-timeout-"));
  tempDirs.push(runWs);
  return {
    owner: LOCAL_OWNER,
    roots: buildStageRoots(runWs, "work"),
    stage: { id: "work", system_prompt: "x", model: "anthropic/claude-sonnet-4-5" },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.stallTimeoutMs !== undefined ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
  };
}

async function waitUntilSettled(run: Promise<unknown>): Promise<void> {
  let settled = false;
  void run.finally(() => {
    settled = true;
  });
  while (!settled) {
    await vi.advanceTimersByTimeAsync(1000);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

beforeEach(() => {
  piSdkMocks.createAgentSession.mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Pi stage timeout", () => {
  it("never aborts a stage without timeoutMs when the stall watchdog is off", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { abort } = scriptSession(async (tools, messages) => {
      started();
      await gate;
      await tools
        .find((t) => t.name === "emit_stage_envelope")!
        .execute("emit-1", { status: "success", summary: "done", artifacts: [] });
      messages.push({ role: "assistant", stopReason: "stop" });
    });
    const input = await stageInput({ stallTimeoutMs: 0 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = new PiAgentAdapter().runStage(input);
    await running;
    await vi.advanceTimersByTimeAsync(100 * 60 * 60 * 1000);
    expect(abort).not.toHaveBeenCalled();

    release();
    const result = await run;
    expect(result.ok).toBe(true);
  });

  it("fails with the timeout reason when timeoutMs elapses", async () => {
    const { abort } = scriptSession(() => new Promise<void>(() => {}));
    const input = await stageInput({ timeoutMs: 5000, stallTimeoutMs: 0 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = new PiAgentAdapter().runStage(input);
    let settled = false;
    void run.finally(() => {
      settled = true;
    });
    while (!settled) {
      await vi.advanceTimersByTimeAsync(5000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const result = await run;
    expect(abort).toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(`${STAGE_TIMEOUT_REASON_PREFIX}5000ms`);
    }
  });

  it("fails a quiet stage with the stall reason when timeout_ms is unset", async () => {
    const { abort } = scriptSession(() => new Promise<void>(() => {}));
    const input = await stageInput({ stallTimeoutMs: 2000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = new PiAgentAdapter().runStage(input);
    await waitUntilSettled(run);
    const result = await run;
    expect(abort).toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(stageStallReason(2000));
      expect(result.reason.startsWith(STAGE_STALL_REASON_PREFIX)).toBe(true);
      expect(isStageTimeoutReason(result.reason)).toBe(true);
    }
  });

  it("does not stall while a tool or ask_operator runs", async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let toolStarted!: () => void;
    const toolRunning = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const { abort } = scriptSession(async (tools, messages, emit) => {
      emit({ type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask_operator" });
      toolStarted();
      await toolGate;
      emit({ type: "tool_execution_end", toolCallId: "ask-1" });
      await tools
        .find((t) => t.name === "emit_stage_envelope")!
        .execute("emit-1", { status: "success", summary: "done", artifacts: [] });
      messages.push({ role: "assistant", stopReason: "stop" });
    });
    const input = await stageInput({ stallTimeoutMs: 2000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = new PiAgentAdapter().runStage(input);
    await toolRunning;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(abort).not.toHaveBeenCalled();
    releaseTool();
    const result = await run;
    expect(result.ok).toBe(true);
  });
});
