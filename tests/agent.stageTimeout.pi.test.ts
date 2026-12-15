import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import type { StageRunInput } from "../src/agent/port.js";
import { STAGE_TIMEOUT_REASON_PREFIX } from "../src/agent/stageTimeout.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";

const piSdkMocks = vi.hoisted(() => ({ createAgentSession: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: piSdkMocks.createAgentSession };
});

type Tool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };

function scriptSession(onPrompt: (tools: Tool[], messages: unknown[]) => Promise<void>) {
  const abort = vi.fn(async () => {});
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
          await onPrompt(tools, messages);
        },
        get messages() {
          return messages;
        },
        abort,
        dispose: () => {},
        subscribe: () => () => {},
        agent: { state: { messages }, continue: async () => {} },
      },
    };
  });
  return abort;
}

const tempDirs: string[] = [];

async function stageInput(timeoutMs?: number): Promise<StageRunInput> {
  const runWs = await mkdtemp(path.join(tmpdir(), "sf-pi-timeout-"));
  tempDirs.push(runWs);
  return {
    owner: LOCAL_OWNER,
    roots: buildStageRoots(runWs, "work"),
    stage: { id: "work", system_prompt: "x", model: "anthropic/claude-sonnet-4-5" },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

beforeEach(() => {
  piSdkMocks.createAgentSession.mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Pi stage timeout", () => {
  it("never aborts a stage without timeoutMs, however long it runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const abort = scriptSession(async (tools, messages) => {
      started();
      await gate;
      await tools
        .find((t) => t.name === "emit_stage_envelope")!
        .execute("emit-1", { status: "success", summary: "done", artifacts: [] });
      messages.push({ role: "assistant", stopReason: "stop" });
    });
    const input = await stageInput();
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
    const abort = scriptSession(() => new Promise<void>(() => {}));
    const input = await stageInput(5000);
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
});
