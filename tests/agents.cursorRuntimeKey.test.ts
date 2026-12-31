import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => {
  const setRuntimeApiKey = vi.fn(async () => undefined);
  return {
    setRuntimeApiKey,
    resolveCliModel: vi.fn(() => ({
      model: { id: "auto", provider: "cursor" },
      thinkingLevel: undefined,
      error: undefined,
    })),
    createModelRuntime: vi.fn(async () => ({ setRuntimeApiKey })),
  };
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    resolveCliModel: mocks.resolveCliModel,
    ModelRuntime: {
      ...actual.ModelRuntime,
      create: mocks.createModelRuntime,
    },
  };
});

vi.mock("../src/agent/piSessionFactory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/piSessionFactory.js")>();
  return {
    ...actual,
    createSealedResourceLoader: () => ({
      reload: async () => undefined,
      getExtensions: () => ({ errors: [] }),
    }),
    createPiAgentSession: async () => ({
      session: {
        bindExtensions: async () => undefined,
        setModel: async () => undefined,
        setThinkingLevel: () => undefined,
        dispose: () => undefined,
        subscribe: () => () => undefined,
        prompt: async () => undefined,
        abort: async () => undefined,
      },
    }),
  };
});

import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { createPiAgentRuntime } from "../src/agents/runtime/piRuntime.js";
import type { TurnHooks } from "../src/agents/runtime/types.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { getCursorHostStatus } from "../src/agent/cursorProvider.js";
import { openDefaultPiSession } from "../src/operatorAgent/piModel.js";
import { runInHost, runWithOwner } from "../src/owner/context.js";
import { claimSecretSource } from "../src/secrets/hostSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";

const CREDENTIAL_HOME_ENV = "STAGEFLOW_CREDENTIAL_HOME";

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function definition(overrides: Record<string, unknown> = {}) {
  const parsed = parseAgentDefinition({
    id: "helper",
    name: "Helper",
    instructions: "Help.",
    enabled: true,
    ...overrides,
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

function hooks(): TurnHooks {
  return {
    gate: async () => ({ allow: true }),
    toolStarted: () => undefined,
    toolFinished: () => undefined,
    modelFinished: () => undefined,
    delegate: async () => "sub",
  };
}

describe("cursor runtime API key (no process.env write)", () => {
  afterEach(() => {
    mocks.setRuntimeApiKey.mockClear();
    mocks.resolveCliModel.mockClear();
    mocks.createModelRuntime.mockClear();
  });

  it("opens a cursor-model agent session via setRuntimeApiKey without touching CURSOR_API_KEY", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "sf-cursor-rt-data-"));
    const creds = await mkdtemp(path.join(tmpdir(), "sf-cursor-rt-cred-"));
    const project = await mkdtemp(path.join(tmpdir(), "sf-cursor-rt-proj-"));
    const agentDir = path.join(data, "agent");
    const extensionPath = path.join(data, "fake-cursor-extension.js");
    const credentialKey = path.join(creds, "agent", "cursor-api-key");

    const prev = {
      STAGEFLOW_HOME: process.env.STAGEFLOW_HOME,
      credentialHome: process.env[CREDENTIAL_HOME_ENV],
      CURSOR_API_KEY: process.env.CURSOR_API_KEY,
      CURSOR_API_KEY_FILE: process.env.CURSOR_API_KEY_FILE,
      STAGEFLOW_CURSOR_EXTENSION: process.env.STAGEFLOW_CURSOR_EXTENSION,
      STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS:
        process.env.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS,
    };

    process.env.STAGEFLOW_HOME = data;
    process.env[CREDENTIAL_HOME_ENV] = creds;
    resetGlobalStageflowHomeForTests();
    delete process.env.CURSOR_API_KEY;
    delete process.env.CURSOR_API_KEY_FILE;
    process.env.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS = "1";

    await mkdir(path.dirname(credentialKey), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(credentialKey, "cursor-key-from-credential-root\n");
    await writeFile(extensionPath, "export default {};\n");
    process.env.STAGEFLOW_CURSOR_EXTENSION = extensionPath;

    expect(process.env.CURSOR_API_KEY).toBeUndefined();

    try {
      const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: project, agentDir });
      const turnPromise = runtime.complete({
        sessionId: "cursor-session",
        projectRoot: project,
        definition: definition({ model: { id: "cursor/auto" } }),
        messages: [{ role: "user", text: "hi" }],
        signal: new AbortController().signal,
        onDelta: () => undefined,
        hooks: hooks(),
      });

      expect(process.env.CURSOR_API_KEY).toBeUndefined();
      await turnPromise;
      expect(process.env.CURSOR_API_KEY).toBeUndefined();

      expect(mocks.setRuntimeApiKey).toHaveBeenCalledWith(
        "cursor",
        "cursor-key-from-credential-root",
      );

      await runtime.release?.("cursor-session");
      expect(process.env.CURSOR_API_KEY).toBeUndefined();
    } finally {
      restoreEnv("STAGEFLOW_HOME", prev.STAGEFLOW_HOME);
      restoreEnv(CREDENTIAL_HOME_ENV, prev.credentialHome);
      restoreEnv("CURSOR_API_KEY", prev.CURSOR_API_KEY);
      restoreEnv("CURSOR_API_KEY_FILE", prev.CURSOR_API_KEY_FILE);
      restoreEnv("STAGEFLOW_CURSOR_EXTENSION", prev.STAGEFLOW_CURSOR_EXTENSION);
      restoreEnv(
        "STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS",
        prev.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS,
      );
      resetGlobalStageflowHomeForTests();
    }
  });

  it("opens agent turns and judge calls through model access for the local owner", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "sf-agent-access-data-"));
    const creds = await mkdtemp(path.join(tmpdir(), "sf-agent-access-cred-"));
    const project = await mkdtemp(path.join(tmpdir(), "sf-agent-access-proj-"));
    const extensionPath = path.join(data, "fake-cursor-extension.js");
    const credentialKey = path.join(creds, "agent", "cursor-api-key");
    const prev = {
      STAGEFLOW_HOME: process.env.STAGEFLOW_HOME,
      credentialHome: process.env[CREDENTIAL_HOME_ENV],
      STAGEFLOW_CURSOR_EXTENSION: process.env.STAGEFLOW_CURSOR_EXTENSION,
      STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS: process.env.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS,
    };
    process.env.STAGEFLOW_HOME = data;
    process.env[CREDENTIAL_HOME_ENV] = creds;
    process.env.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS = "1";
    resetGlobalStageflowHomeForTests();
    await mkdir(path.dirname(credentialKey), { recursive: true });
    await writeFile(credentialKey, "cursor-key\n");
    await writeFile(extensionPath, "export default {};\n");
    process.env.STAGEFLOW_CURSOR_EXTENSION = extensionPath;
    try {
      const openModelRuntime = vi.fn(async () => ({ setRuntimeApiKey: mocks.setRuntimeApiKey }) as never);
      const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: project, agentDir: path.join(data, "agent"), modelAccess: { openModelRuntime } });
      const def = definition({ model: { id: "cursor/auto" } });
      await runtime.complete({
        sessionId: "access-session",
        projectRoot: project,
        definition: def,
        messages: [{ role: "user", text: "hi" }],
        signal: new AbortController().signal,
        onDelta: () => undefined,
        hooks: hooks(),
      });
      expect(openModelRuntime).toHaveBeenLastCalledWith({ owner: LOCAL_OWNER, purpose: "agent", attribution: { sessionId: "access-session" } });
      await runtime.judge!({ projectRoot: project, definition: def, prompt: "rate", signal: new AbortController().signal });
      expect(openModelRuntime).toHaveBeenLastCalledWith({ owner: LOCAL_OWNER, purpose: "agent-judge" });
      await runtime.release?.("access-session");
    } finally {
      restoreEnv("STAGEFLOW_HOME", prev.STAGEFLOW_HOME);
      restoreEnv(CREDENTIAL_HOME_ENV, prev.credentialHome);
      restoreEnv("STAGEFLOW_CURSOR_EXTENSION", prev.STAGEFLOW_CURSOR_EXTENSION);
      restoreEnv("STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS", prev.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS);
      resetGlobalStageflowHomeForTests();
    }
  });

  it("gives another owner's agent and Workshop sessions only their own Cursor key", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "sf-cursor-own-data-"));
    const project = await mkdtemp(path.join(tmpdir(), "sf-cursor-own-proj-"));
    const extensionPath = path.join(data, "fake-cursor-extension.js");
    const saved = { ...process.env };
    process.env.STAGEFLOW_HOME = data;
    process.env[CREDENTIAL_HOME_ENV] = data;
    process.env.CURSOR_API_KEY = "host-cursor-value";
    delete process.env.CURSOR_API_KEY_FILE;
    process.env.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS = "1";
    process.env.STAGEFLOW_CURSOR_EXTENSION = extensionPath;
    resetGlobalStageflowHomeForTests();
    await writeFile(extensionPath, "export default {};\n");

    const hostOwner = { id: "host" };
    const alice = { id: "alice" };
    const bob = { id: "bob" };
    const source = new MemorySecretSource();
    await source.set(alice, "cursor", "api-key", "alice-cursor-value");
    const release = claimSecretSource(source);
    const modelAccess = { openModelRuntime: async () => ({ setRuntimeApiKey: mocks.setRuntimeApiKey }) as never };
    const agentTurn = async (owner: { id: string }) => {
      const runtime = createPiAgentRuntime({ owner, cwd: project, agentDir: path.join(data, "agent"), modelAccess });
      await runtime.complete({
        sessionId: `session-${owner.id}`,
        projectRoot: project,
        definition: definition({ model: { id: "cursor/auto" } }),
        messages: [{ role: "user", text: "hi" }],
        signal: new AbortController().signal,
        onDelta: () => undefined,
        hooks: hooks(),
      });
      await runtime.release?.(`session-${owner.id}`);
    };
    const workshopSession = async (owner: { id: string }) => {
      const handle = await openDefaultPiSession(
        {
          cwd: project,
          agentDir: path.join(data, "workshop"),
          systemPrompt: "Help.",
          toolNames: [],
          customTools: [],
          modelId: "cursor/auto",
          authPath: path.join(data, "auth.json"),
          owner,
        },
        modelAccess,
      );
      await handle.shutdown?.();
    };
    const asWork = <T>(owner: { id: string }, fn: () => Promise<T>) =>
      runInHost(hostOwner, () => runWithOwner(owner, fn));

    try {
      for (const open of [agentTurn, workshopSession]) {
        for (const [owner, key] of [[hostOwner, "host-cursor-value"], [alice, "alice-cursor-value"]] as const) {
          mocks.setRuntimeApiKey.mockClear();
          await asWork(owner, () => open(owner));
          expect(mocks.setRuntimeApiKey.mock.calls).toEqual([["cursor", key]]);
        }
        mocks.setRuntimeApiKey.mockClear();
        await expect(asWork(bob, () => open(bob))).rejects.toThrow("Cursor API key is missing");
        expect(mocks.setRuntimeApiKey).not.toHaveBeenCalled();
      }
      expect((await asWork(bob, () => getCursorHostStatus())).cursorApiKeyConfigured).toBe(false);
      expect((await asWork(hostOwner, () => getCursorHostStatus())).cursorApiKeyConfigured).toBe(true);
    } finally {
      release();
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
      resetGlobalStageflowHomeForTests();
    }
  });
});
