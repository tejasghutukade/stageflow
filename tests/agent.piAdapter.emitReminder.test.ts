import { mkdtemp, rm } from "node:fs/promises";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import type { StageRunInput } from "../src/agent/port.js";
import * as sessionWiring from "../src/compaction/sessionWiring.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";

const piSdkMocks = vi.hoisted(() => ({ createAgentSession: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: piSdkMocks.createAgentSession };
});

type Tool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };

/**
 * A scripted session: `turns[i]` runs on the i-th prompt with the stage's tools and the
 * message list. Every prompt text is recorded.
 */
function scriptSession(turns: Array<(tools: Tool[], messages: unknown[]) => Promise<void> | void>) {
  const prompts: string[] = [];
  piSdkMocks.createAgentSession.mockImplementation(async (options: { customTools?: Tool[] }) => {
    const messages: unknown[] = [];
    const tools = options?.customTools ?? [];
    return {
      session: {
        bindExtensions: async () => {},
        setModel: async () => {},
        setThinkingLevel: () => {},
        async prompt(text: string) {
          prompts.push(text);
          messages.push({ role: "user", content: text });
          const turn = turns.shift();
          if (turn) await turn(tools, messages);
          else messages.push({ role: "assistant", stopReason: "stop" });
        },
        get messages() {
          return messages;
        },
        abort: async () => {},
        dispose: () => {},
        subscribe: () => () => {},
        agent: { state: { messages }, continue: async () => {} },
      },
    };
  });
  return prompts;
}

const emit = (tools: Tool[], params: unknown) =>
  tools.find((t) => t.name === "emit_stage_envelope")!.execute("emit-1", params);

const tempDirs: string[] = [];

async function input(stage: Partial<StageRunInput["stage"]> = {}): Promise<StageRunInput> {
  const runWs = await mkdtemp(path.join(tmpdir(), "sf-pi-reminder-"));
  tempDirs.push(runWs);
  return {
    owner: LOCAL_OWNER,
    roots: buildStageRoots(runWs, "clarify"),
    stage: { id: "clarify", system_prompt: "x", model: "anthropic/claude-sonnet-4-5", ...stage },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
  };
}

beforeEach(() => piSdkMocks.createAgentSession.mockReset());
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Pi stage: turn ends without an envelope", () => {
  it("sends a reminder and succeeds when the agent then emits", async () => {
    const prompts = scriptSession([
      (_tools, messages) => {
        messages.push({ role: "assistant", stopReason: "stop" });
      },
      async (tools, messages) => {
        await emit(tools, { status: "success", summary: "done", artifacts: [] });
        messages.push({ role: "assistant", stopReason: "stop" });
      },
    ]);
    const result = await new PiAgentAdapter().runStage(await input({ independence: "strict" }));
    expect(result.ok).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Reminder 1 of 2");
  });

  it("fails as missing emit after two unanswered reminders", async () => {
    const prompts = scriptSession([]);
    const result = await new PiAgentAdapter().runStage(await input({ independence: "strict" }));
    expect(result).toMatchObject({ ok: false, reason: "missing emit_stage_envelope" });
    expect(prompts).toHaveLength(3);
  });

  it("reports the provider error instead of a missing emit, without reminders", async () => {
    const prompts = scriptSession([
      (_tools, messages) => {
        messages.push({
          role: "assistant",
          stopReason: "error",
          errorMessage: "Cursor SDK runs require a Cursor SDK API key.",
        });
      },
    ]);
    const result = await new PiAgentAdapter().runStage(await input());
    expect(result).toMatchObject({
      ok: false,
      reason: "provider error: Cursor SDK runs require a Cursor SDK API key.",
    });
    expect(prompts).toHaveLength(1);
  });

  it("keeps going with continuation text when the stage omits independence", async () => {
    const prompts = scriptSession([]);
    const result = await new PiAgentAdapter().runStage(await input());
    expect(result).toMatchObject({ ok: false, reason: "missing emit_stage_envelope" });
    expect(prompts).toHaveLength(1 + 20);
    expect(prompts[1]).toContain("Keep working");
    expect(prompts[1]).not.toMatch(/Reminder \d+ of \d+/);
    expect(prompts[1]).not.toContain('status "failure"');
    expect(prompts.every((prompt, index) => index === 0 || prompt.includes("Keep working"))).toBe(true);
  });

  it("does not remind after an agent-declared failure", async () => {
    const prompts = scriptSession([
      async (tools, messages) => {
        await emit(tools, { status: "failure", summary: "LinkedIn showed a checkpoint", artifacts: [] });
        messages.push({ role: "assistant", stopReason: "stop" });
      },
    ]);
    const result = await new PiAgentAdapter().runStage(await input());
    expect(result).toMatchObject({ ok: false, reason: "status: failure" });
    expect(prompts).toHaveLength(1);
  });
});

describe("Pi stage compaction independence", () => {
  it("opens the stage session at that stage's independence level", async () => {
    const spy = vi.spyOn(sessionWiring, "createSessionContextWiring");
    const succeed = async (tools: Tool[], messages: unknown[]) => {
      await emit(tools, { status: "success", summary: "done", artifacts: [] });
      messages.push({ role: "assistant", stopReason: "stop" });
    };
    try {
      scriptSession([succeed]);
      await new PiAgentAdapter().runStage(await input({ independence: "open" }));
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ workingState: true, independence: "open" }));
      spy.mockClear();
      scriptSession([succeed]);
      await new PiAgentAdapter().runStage(await input());
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ workingState: true, independence: "persistent" }));
    } finally {
      spy.mockRestore();
    }
  });
});
