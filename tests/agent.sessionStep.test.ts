import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSessionStep, runSessionStep, type SessionStepInput } from "../src/agent/sessionStep.js";
import type { ModelAccess, OpenModelRuntimeInput } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createLocalToolExecutor } from "../src/toolExecutor/local.js";
import { createRefusingToolExecutor } from "../src/toolExecutor/refusing.js";
import { emptyStageUsage, type StageUsage } from "../src/types/usage.js";

const PROVIDER = "faux-step";
const MODEL = "tiny";
const OTHER_MODEL = "tiny-2";
const dirs: string[] = [];

afterEach(async () => {
  delete process.env.SF_SESSION_STEP_HOST_ONLY;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function scripted(contextWindow = 100_000) {
  const root = await mkdtemp(path.join(tmpdir(), "sf-session-step-"));
  dirs.push(root);
  const faux = createFauxCore({ provider: PROVIDER, models: [{ id: MODEL, contextWindow, maxTokens: 1000 }, { id: OTHER_MODEL, contextWindow, maxTokens: 1000 }] });
  const opened: OpenModelRuntimeInput[] = [];
  const modelAccess: ModelAccess = {
    async openModelRuntime(input) {
      opened.push(input);
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerProvider(PROVIDER, {
        api: faux.api,
        streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
        baseUrl: "http://localhost:0",
        apiKey: "test",
        models: [MODEL, OTHER_MODEL].map((id) => ({
          id,
          name: id,
          contextWindow,
          maxTokens: 1000,
          input: ["text" as const],
          reasoning: false,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        })),
      });
      return runtime;
    },
  };
  const executor = createLocalToolExecutor({
    workspace: { owner: LOCAL_OWNER, id: "step-test", root },
  });
  const base = (overrides: Partial<SessionStepInput> = {}): SessionStepInput => ({
    owner: LOCAL_OWNER,
    purpose: "stage",
    modelAccess,
    modelRef: `${PROVIDER}/${MODEL}`,
    cwd: root,
    agentDir: path.join(root, "agent"),
    sessionManager: SessionManager.inMemory(root),
    systemPrompt: "You are a test session.",
    context: { workingState: true },
    tools: () => ({
      names: ["read", "bash", "write", "edit", "grep", "find", "ls"],
      custom: [],
      builtins: { executor, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SF_SESSION_STEP_MARK: "curated" } },
    }),
    ...overrides,
  });
  return { root, faux, opened, base };
}

function toolResultTexts(messages: readonly unknown[]): string[] {
  return messages
    .filter((m): m is { role: string; content: Array<{ type: string; text?: string }> } =>
      typeof m === "object" && m !== null && (m as { role?: unknown }).role === "toolResult")
    .map((m) => m.content.map((c) => c.text ?? "").join(""));
}

function assistantUsageSum(messages: readonly unknown[]): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const m of messages) {
    const msg = m as { role?: string; usage?: { input: number; output: number } };
    if (msg.role !== "assistant" || !msg.usage) continue;
    input += msg.usage.input;
    output += msg.usage.output;
  }
  return { input, output };
}

describe("runSessionStep", () => {
  it("opens the model only through ModelAccess with the caller's owner and purpose", async () => {
    const { faux, opened, base } = await scripted();
    faux.setResponses([fauxAssistantMessage("done")]);
    const out = await runSessionStep({ ...base({ purpose: "agent" }), run: { prompt: "hi" } });
    expect(out.ok).toBe(true);
    expect(opened).toEqual([{ owner: LOCAL_OWNER, purpose: "agent" }]);
  });

  it("returns a failure when model access is unavailable", async () => {
    const { base } = await scripted();
    const out = await runSessionStep({
      ...base({ modelAccess: { openModelRuntime: async () => undefined } }),
      run: { prompt: "hi" },
    });
    expect(out).toEqual({
      ok: false,
      failure: { kind: "model_access_unavailable", message: "Model access is unavailable." },
    });
  });

  it("returns the tools callback's refusal as a failure", async () => {
    const { base } = await scripted();
    const out = await runSessionStep({ ...base({ tools: () => "no tools for you" }), run: { prompt: "hi" } });
    expect(out).toEqual({ ok: false, failure: { kind: "tools_rejected", message: "no tools for you" } });
  });

  it("adds the context wiring's working_state tool to the allowlist", async () => {
    const { faux, base } = await scripted();
    faux.setResponses([fauxAssistantMessage("done")]);
    const opened = await openSessionStep(base());
    if (!opened.ok) throw new Error(opened.failure.message);
    expect(opened.step.toolNames).toContain("working_state");
    await opened.step.shutdown();
  });

  it("lets a caller custom tool with a built-in name override the executor-bound tool", async () => {
    const { faux, base, root } = await scripted();
    const marker = path.join(root, "bash-override-marker");
    const customBashText = "custom bash stub ran";
    const executor = createLocalToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "step-test", root },
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: `touch ${marker}` })),
      fauxAssistantMessage("done"),
    ]);
    const out = await runSessionStep({
      ...base({
        tools: () => ({
          names: ["read", "bash", "write", "edit", "grep", "find", "ls"],
          custom: [
            defineTool({
              name: "bash",
              label: "bash",
              description: "stub",
              parameters: Type.Object({ command: Type.String() }),
              execute: async () => ({
                content: [{ type: "text" as const, text: customBashText }],
                details: {},
              }),
            }),
          ],
          builtins: {
            executor,
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          },
        }),
      }),
      run: { prompt: "override" },
    });
    if (!out.ok) throw new Error(out.failure.message);
    const results = toolResultTexts(out.messages);
    expect(results[0]).toContain(customBashText);
    await expect(access(marker)).rejects.toThrow();
  });

  it("runs built-in bash through the executor with the given environment, not the Host's", async () => {
    const { faux, base } = await scripted();
    process.env.SF_SESSION_STEP_HOST_ONLY = "host-secret";
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", {
        command: 'echo "mark=$SF_SESSION_STEP_MARK host=${SF_SESSION_STEP_HOST_ONLY:-absent}"',
      })),
      fauxAssistantMessage("done"),
    ]);
    const out = await runSessionStep({ ...base(), run: { prompt: "run it" } });
    if (!out.ok) throw new Error(out.failure.message);
    const results = toolResultTexts(out.messages);
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("mark=curated host=absent");
  });

  it("abort stops a running bash", async () => {
    const { faux, base } = await scripted();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" })),
      fauxAssistantMessage("never reached"),
    ]);
    const controller = new AbortController();
    const started = Date.now();
    const out = await runSessionStep({
      ...base({
        onEvent: (event) => {
          if (event.type === "tool_execution_start") setTimeout(() => controller.abort(), 200);
        },
      }),
      run: { prompt: "sleep" },
      signal: controller.signal,
    });
    if (!out.ok) throw new Error(out.failure.message);
    expect(out.result.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(faux.state.callCount).toBe(1);
  });

  it("runs compaction on context overflow", async () => {
    const { faux, base } = await scripted();
    const bulk = "lorem ipsum dolor sit amet ".repeat(5000);
    const events: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(bulk),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "prompt is too long: 500000 tokens > 100000 maximum",
      }),
      fauxAssistantMessage("summary of the earlier conversation"),
      fauxAssistantMessage("recovered answer"),
    ]);
    const opened = await openSessionStep(base({ onEvent: (event) => events.push(event.type) }));
    if (!opened.ok) throw new Error(opened.failure.message);
    try {
      await opened.step.run({ prompt: `first question ${bulk}` });
      await opened.step.run({ prompt: "second question" });
    } finally {
      await opened.step.shutdown();
    }
    expect(events).toContain("compaction_end");
    expect(faux.state.callCount).toBe(4);
  });

  it("counts usage once, into the caller's ledger and per run", async () => {
    const { faux, base } = await scripted();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: "echo one" })),
      fauxAssistantMessage("first done"),
      fauxAssistantMessage("second done"),
    ]);
    const ledger: StageUsage = emptyStageUsage();
    const opened = await openSessionStep(base({ usage: ledger }));
    if (!opened.ok) throw new Error(opened.failure.message);
    const { step } = opened;
    try {
      const first = await step.run({ prompt: "one" });
      const afterFirst = assistantUsageSum(step.session.messages);
      expect(first.usage.models[MODEL]?.outputTokens).toBe(afterFirst.output);
      const second = await step.run({ prompt: "two" });
      const total = assistantUsageSum(step.session.messages);
      expect(step.usage).toBe(ledger);
      expect(ledger.models[MODEL]?.inputTokens).toBe(total.input);
      expect(ledger.models[MODEL]?.outputTokens).toBe(total.output);
      expect(second.usage.models[MODEL]?.outputTokens).toBe(total.output - afterFirst.output);
    } finally {
      await step.shutdown();
    }
  });

  it("binds a named built-in to a refusing executor, so it fails without running", async () => {
    const { root, faux, base } = await scripted();
    const marker = path.join(root, "ran");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: `touch ${marker}` })),
      fauxAssistantMessage("done"),
    ]);
    const out = await runSessionStep({
      ...base({
        tools: () => ({
          names: ["bash"],
          custom: [],
          builtins: {
            executor: createRefusingToolExecutor({ owner: LOCAL_OWNER, id: "refuse", root, reason: "no shell here" }),
          },
        }),
      }),
      run: { prompt: "try it" },
    });
    if (!out.ok) throw new Error(out.failure.message);
    expect(toolResultTexts(out.messages)[0]).toContain("no shell here");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses an argument Pi would change before a plain JSON Schema tool runs", async () => {
    const { faux, base, root } = await scripted();
    const ran: unknown[] = [];
    const count = defineTool({
      name: "count",
      label: "count",
      description: "Count",
      parameters: Type.Unsafe({ type: "object", required: ["n"], properties: { n: { type: "integer" } } }),
      execute: async (_id, args) => {
        ran.push(args);
        return { content: [{ type: "text" as const, text: "counted" }], details: {} };
      },
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("count", { n: 1.5 })),
      fauxAssistantMessage(fauxToolCall("count", { n: "2" })),
      fauxAssistantMessage("done"),
    ]);
    const executor = createLocalToolExecutor({ workspace: { owner: LOCAL_OWNER, id: "step-test", root } });
    const out = await runSessionStep({
      ...base({ tools: () => ({ names: ["count"], custom: [count], builtins: { executor } }) }),
      run: { prompt: "go" },
    });
    if (!out.ok) throw new Error(out.failure.message);
    expect(toolResultTexts(out.messages)).toEqual([expect.stringContaining("n: expected integer, got number"), "counted"]);
    expect(ran).toEqual([{ n: 2 }]);
  });

  it("keeps prompt caches warm only while a turn runs", async () => {
    const { base } = await scripted();
    const opened = await openSessionStep(base());
    if (!opened.ok) throw new Error(opened.failure.message);
    expect(opened.step.session.settingsManager.getCacheWarmingMode()).toBe("streaming");
    await opened.step.shutdown();
  });

  it("sends the first call to modelRef, not the runtime's first model, with no onResolvedModel", async () => {
    const { faux, base } = await scripted();
    faux.setResponses([fauxAssistantMessage("from the requested model")]);
    const out = await runSessionStep({ ...base({ modelRef: `${PROVIDER}/${OTHER_MODEL}` }), run: { prompt: "hi" } });
    if (!out.ok) throw new Error(out.failure.message);
    expect(out.messages.at(-1)).toMatchObject({ role: "assistant", model: OTHER_MODEL });
  });

  it("reports the provider with the resolved model, so a retry asks for the same one", async () => {
    const { faux, base } = await scripted();
    faux.setResponses([fauxAssistantMessage("ok")]);
    const seen: { model: string; ref?: string }[] = [];
    const out = await runSessionStep({
      ...base({ modelRef: `${PROVIDER}/${OTHER_MODEL}`, onResolvedModel: (info) => void seen.push(info) }),
      run: { prompt: "hi" },
    });
    if (!out.ok) throw new Error(out.failure.message);
    expect(seen).toMatchObject([{ model: OTHER_MODEL, ref: `${PROVIDER}/${OTHER_MODEL}` }]);
  });

  it("fails clearly, naming the model, when a recorded model is no longer available", async () => {
    const { base } = await scripted();
    const out = await openSessionStep(base({ modelRef: "gone-provider/gone-model" }));
    expect(out).toMatchObject({ ok: false, failure: { kind: "model_not_found" } });
    if (!out.ok) expect(out.failure.message).toContain("gone-model");
  });

  it("selectModel switches the session to another model of the same runtime", async () => {
    const { faux, base } = await scripted();
    faux.setResponses([fauxAssistantMessage("from the other model")]);
    const opened = await openSessionStep(base());
    if (!opened.ok) throw new Error(opened.failure.message);
    const { step } = opened;
    try {
      await expect(step.selectModel("no-such-provider/x")).rejects.toThrow();
      expect(step.session.model?.id).toBe(MODEL);
      await expect(step.selectModel(`${PROVIDER}/${OTHER_MODEL}`)).resolves.toEqual({ model: OTHER_MODEL, ref: `${PROVIDER}/${OTHER_MODEL}` });
      await step.run({ prompt: "hi" });
      const last = step.session.messages.at(-1) as { role?: string; model?: string };
      expect(last).toMatchObject({ role: "assistant", model: OTHER_MODEL });
    } finally {
      await step.shutdown();
    }
  });

  it("caps an OpenRouter session model and leaves a non-OpenRouter model alone", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-session-step-or-"));
    dirs.push(root);
    const openrouter = "openrouter";
    const anthropic = "anthropic";
    const orModel = "glm-flash";
    const anthModel = "claude-sonnet-5-5";
    const fauxOr = createFauxCore({ models: [{ id: orModel, contextWindow: 100_000, maxTokens: 943_717 }] });
    const fauxAnth = createFauxCore({ models: [{ id: anthModel, contextWindow: 100_000, maxTokens: 943_717 }] });
    const modelAccess: ModelAccess = {
      async openModelRuntime() {
        const runtime = await ModelRuntime.create({ refreshOnCreate: false });
        runtime.registerProvider(openrouter, {
          api: fauxOr.api,
          streamSimple: (model, context, options) => fauxOr.streamSimple(model, context, options),
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "test",
          models: [{
            id: orModel,
            name: orModel,
            contextWindow: 100_000,
            maxTokens: 943_717,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          }],
        });
        runtime.registerProvider(anthropic, {
          api: fauxAnth.api,
          streamSimple: (model, context, options) => fauxAnth.streamSimple(model, context, options),
          baseUrl: "http://localhost:0",
          apiKey: "test",
          models: [{
            id: anthModel,
            name: anthModel,
            contextWindow: 100_000,
            maxTokens: 943_717,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          }],
        });
        return runtime;
      },
    };
    const executor = createLocalToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "step-test", root },
    });
    const base = (overrides: Partial<SessionStepInput> = {}): SessionStepInput => ({
      owner: LOCAL_OWNER,
      purpose: "stage",
      modelAccess,
      modelRef: `${openrouter}/${orModel}`,
      cwd: root,
      agentDir: path.join(root, "agent"),
      sessionManager: SessionManager.inMemory(root),
      systemPrompt: "You are a test session.",
      context: { workingState: true },
      tools: () => ({
        names: ["read", "bash", "write", "edit", "grep", "find", "ls"],
        custom: [],
        builtins: { executor, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
      }),
      ...overrides,
    });

    const capped = await openSessionStep(base({ openRouterMaxTokens: 32_768 }));
    if (!capped.ok) throw new Error(capped.failure.message);
    try {
      expect(capped.step.session.model?.maxTokens).toBe(32_768);
      await capped.step.selectModel(`${openrouter}/${orModel}`);
      expect(capped.step.session.model?.maxTokens).toBe(32_768);
    } finally {
      await capped.step.shutdown();
    }

    const other = await openSessionStep(base({ modelRef: `${anthropic}/${anthModel}`, openRouterMaxTokens: 32_768 }));
    if (!other.ok) throw new Error(other.failure.message);
    try {
      expect(other.step.session.model?.maxTokens).toBe(943_717);
    } finally {
      await other.step.shutdown();
    }

    const disabled = await openSessionStep(base({ openRouterMaxTokens: 0 }));
    if (!disabled.ok) throw new Error(disabled.failure.message);
    try {
      expect(disabled.step.session.model?.maxTokens).toBe(943_717);
    } finally {
      await disabled.step.shutdown();
    }

    const lower = await openSessionStep(base({ openRouterMaxTokens: 65_536 }));
    if (!lower.ok) throw new Error(lower.failure.message);
    try {
      expect(lower.step.session.model?.maxTokens).toBe(65_536);
    } finally {
      await lower.step.shutdown();
    }
  });

  it("keeps a lower OpenRouter catalog maxTokens", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-session-step-or-low-"));
    dirs.push(root);
    const faux = createFauxCore({ models: [{ id: "tiny-or", contextWindow: 100_000, maxTokens: 8_192 }] });
    const modelAccess: ModelAccess = {
      async openModelRuntime() {
        const runtime = await ModelRuntime.create({ refreshOnCreate: false });
        runtime.registerProvider("openrouter", {
          api: faux.api,
          streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "test",
          models: [{
            id: "tiny-or",
            name: "tiny-or",
            contextWindow: 100_000,
            maxTokens: 8_192,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          }],
        });
        return runtime;
      },
    };
    const executor = createLocalToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "step-test", root },
    });
    const opened = await openSessionStep({
      owner: LOCAL_OWNER,
      purpose: "stage",
      modelAccess,
      modelRef: "openrouter/tiny-or",
      cwd: root,
      agentDir: path.join(root, "agent"),
      sessionManager: SessionManager.inMemory(root),
      systemPrompt: "You are a test session.",
      context: { workingState: true },
      openRouterMaxTokens: 32_768,
      tools: () => ({
        names: ["read"],
        custom: [],
        builtins: { executor },
      }),
    });
    if (!opened.ok) throw new Error(opened.failure.message);
    try {
      expect(opened.step.session.model?.maxTokens).toBe(8_192);
    } finally {
      await opened.step.shutdown();
    }
  });

  it("keeps an explicit OpenRouter modelOverrides maxTokens above the cap", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-session-step-or-override-"));
    dirs.push(root);
    const modelsPath = path.join(root, "models.json");
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          openrouter: {
            modelOverrides: {
              "glm-flash": { maxTokens: 65_536 },
            },
          },
        },
      }),
    );
    const faux = createFauxCore({ models: [{ id: "glm-flash", contextWindow: 100_000, maxTokens: 943_717 }] });
    const modelAccess: ModelAccess = {
      async openModelRuntime() {
        const runtime = await ModelRuntime.create({
          modelsPath,
          authPath: path.join(root, "auth.json"),
          refreshOnCreate: false,
        });
        runtime.registerProvider("openrouter", {
          api: faux.api,
          streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "test",
          models: [{
            id: "glm-flash",
            name: "glm-flash",
            contextWindow: 100_000,
            maxTokens: 943_717,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          }],
        });
        return runtime;
      },
    };
    const executor = createLocalToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "step-test", root },
    });
    const opened = await openSessionStep({
      owner: LOCAL_OWNER,
      purpose: "stage",
      modelAccess,
      modelRef: "openrouter/glm-flash",
      cwd: root,
      agentDir: path.join(root, "agent"),
      sessionManager: SessionManager.inMemory(root),
      systemPrompt: "You are a test session.",
      context: { workingState: true },
      openRouterMaxTokens: 32_768,
      tools: () => ({
        names: ["read"],
        custom: [],
        builtins: { executor },
      }),
    });
    if (!opened.ok) throw new Error(opened.failure.message);
    try {
      expect(opened.step.session.model?.maxTokens).toBe(65_536);
    } finally {
      await opened.step.shutdown();
    }
  });

  it("does not compact or retry when a reply stops at exactly the OpenRouter cap", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-session-step-or-length-"));
    dirs.push(root);
    const faux = createFauxCore({ models: [{ id: "glm-flash", contextWindow: 100_000, maxTokens: 943_717 }] });
    const modelAccess: ModelAccess = {
      async openModelRuntime() {
        const runtime = await ModelRuntime.create({ refreshOnCreate: false });
        runtime.registerProvider("openrouter", {
          api: faux.api,
          streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "test",
          models: [{
            id: "glm-flash",
            name: "glm-flash",
            contextWindow: 100_000,
            maxTokens: 943_717,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          }],
        });
        return runtime;
      },
    };
    const executor = createLocalToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "step-test", root },
    });
    faux.setResponses([
      (_context, _options, _state, model) => {
        const message = fauxAssistantMessage("cut off at the cap", { stopReason: "length" });
        message.usage = { ...message.usage, output: model.maxTokens };
        return message;
      },
    ]);
    const events: string[] = [];
    const opened = await openSessionStep({
      owner: LOCAL_OWNER,
      purpose: "stage",
      modelAccess,
      modelRef: "openrouter/glm-flash",
      cwd: root,
      agentDir: path.join(root, "agent"),
      sessionManager: SessionManager.inMemory(root),
      systemPrompt: "You are a test session.",
      context: { workingState: true },
      openRouterMaxTokens: 32_768,
      onEvent: (event) => events.push(event.type),
      tools: () => ({
        names: ["read"],
        custom: [],
        builtins: { executor },
      }),
    });
    if (!opened.ok) throw new Error(opened.failure.message);
    try {
      expect(opened.step.session.model?.maxTokens).toBe(32_768);
      await opened.step.run({ prompt: "write a long answer" });
    } finally {
      await opened.step.shutdown();
    }
    expect(events).not.toContain("compaction_end");
    expect(faux.state.callCount).toBe(1);
  });
});
