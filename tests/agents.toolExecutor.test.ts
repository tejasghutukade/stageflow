import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import {
  AGENT_STATE_WRITE_DENIED,
  buildAgentToolEnv,
  createAgentToolExecutor,
} from "../src/agents/runtime/agentExecutor.js";
import { createPiAgentRuntime } from "../src/agents/runtime/piRuntime.js";
import type { TurnHooks } from "../src/agents/runtime/types.js";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { createFunctionInvoker } from "../src/functions/invoke.js";
import { FunctionService } from "../src/functions/service.js";
import { SqliteFunctionStore } from "../src/runstore/sqlite/functionStore.js";
import { createRunStoreWithConnection } from "../src/runstore/createStore.js";
import { MEMORY_STORE_BASH_DENIED } from "../src/memory/bashDeny.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { withExecEnv } from "../src/toolExecutor/execEnv.js";

const HOST_ONLY = "SF_AGENT_TEST_HOST_ONLY";
const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  setEnv(HOST_ONLY, "host-secret");
});

afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  resetGlobalStageflowHomeForTests();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("agent tool environment", () => {
  it("keeps the allowlist, drops Host-only variables, provider keys and the stage-worker marker", () => {
    const env = buildAgentToolEnv({
      PATH: "/usr/bin",
      HOME: "/home/me",
      [HOST_ONLY]: "x",
      ANTHROPIC_API_KEY: "sk-provider",
      STAGEFLOW_STAGE_ENV_ALLOW: "SF_ALLOWED_ONE",
      SF_ALLOWED_ONE: "yes",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/me");
    expect(env.SF_ALLOWED_ONE).toBe("yes");
    expect(env[HOST_ONLY]).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.SF_STAGE_WORKER).toBeUndefined();
  });

  it("an agent's bash cannot read a Host variable that is not on the allowlist", async () => {
    const project = await tempDir("sf-agent-env-");
    const tools = createAgentToolExecutor({
      owner: LOCAL_OWNER,
      sessionId: "s",
      projectRoot: project,
      stageflowHome: await tempDir("sf-agent-home-"),
    });
    const result = await withExecEnv(tools.executor, tools.env).exec({
      command: `echo "host=\${${HOST_ONLY}:-absent}"`,
    });
    expect(result.stdout).toContain("host=absent");
  });
});

describe("agent tool rules", () => {
  it("blocks a write to an agent definition before anything is written", async () => {
    const project = await tempDir("sf-agent-rules-");
    const tools = createAgentToolExecutor({
      owner: LOCAL_OWNER,
      sessionId: "s",
      projectRoot: project,
      stageflowHome: await tempDir("sf-agent-home-"),
    });
    const target = path.join(project, "agents", "evil.agent.yaml");
    await expect(tools.executor.mkdir(path.dirname(target))).resolves.toBeUndefined();
    await expect(tools.executor.writeFile(target, "id: evil\n")).rejects.toThrow(AGENT_STATE_WRITE_DENIED);
    expect(existsSync(target)).toBe(false);
    await tools.executor.writeFile(path.join(project, "notes.md"), "ok");
    expect(existsSync(path.join(project, "notes.md"))).toBe(true);
  });

  it("blocks a write into the Stageflow home outside the project", async () => {
    const project = await tempDir("sf-agent-rules-");
    const home = await tempDir("sf-agent-home-");
    const tools = createAgentToolExecutor({ owner: LOCAL_OWNER, sessionId: "s", projectRoot: project, stageflowHome: home });
    await expect(tools.executor.writeFile(path.join(home, "state.json"), "{}")).rejects.toThrow(AGENT_STATE_WRITE_DENIED);
    expect(existsSync(path.join(home, "state.json"))).toBe(false);
  });

  it("blocks a shell command that names the memory store before it runs", async () => {
    const project = await tempDir("sf-agent-rules-");
    const home = await tempDir("sf-agent-home-");
    const tools = createAgentToolExecutor({
      owner: LOCAL_OWNER,
      sessionId: "s",
      projectRoot: project,
      stageflowHome: home,
      memoryHome: home,
    });
    const marker = path.join(project, "ran");
    await expect(
      tools.executor.exec({ command: `touch ${marker}; echo x > ${path.join(home, "memories", "m.md")}` }),
    ).rejects.toThrow(MEMORY_STORE_BASH_DENIED);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("project agent turns run built-in tools through the executor", () => {
  it("a granted bash runs in the project with the curated environment", async () => {
    const data = await tempDir("sf-agent-turn-data-");
    const creds = await tempDir("sf-agent-turn-cred-");
    const project = await tempDir("sf-agent-turn-proj-");
    setEnv("STAGEFLOW_HOME", data);
    setEnv("STAGEFLOW_CREDENTIAL_HOME", creds);
    resetGlobalStageflowHomeForTests();
    await mkdir(path.join(creds, "agent"), { recursive: true });
    await writeFile(path.join(creds, "agent", "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "x" } }));

    const faux = createFauxCore({ models: [{ id: "tiny", contextWindow: 100_000, maxTokens: 1000 }] });
    const modelAccess: ModelAccess = {
      async openModelRuntime() {
        const runtime = await ModelRuntime.create({ refreshOnCreate: false });
        runtime.registerProvider("faux-agent", {
          api: faux.api,
          streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
          baseUrl: "http://localhost:0",
          apiKey: "test",
          models: [{
            id: "tiny",
            name: "tiny",
            contextWindow: 100_000,
            maxTokens: 1000,
            input: ["text"],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }],
        });
        return runtime;
      },
    };
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: `pwd; echo "host=\${${HOST_ONLY}:-absent}"` })),
      fauxAssistantMessage("done"),
    ]);
    const parsed = parseAgentDefinition({
      id: "helper",
      name: "Helper",
      instructions: "Help.",
      enabled: true,
      model: { id: "faux-agent/tiny" },
      tools: { builtin: ["shell"] },
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const hooks: TurnHooks = {
      gate: async () => ({ allow: true }),
      toolStarted: () => undefined,
      toolFinished: () => undefined,
      modelFinished: () => undefined,
      delegate: async () => "",
    };
    const runtime = createPiAgentRuntime({
  owner: LOCAL_OWNER, cwd: project, agentDir: path.join(data, "agent"), modelAccess });
    try {
      const result = await runtime.complete({
        sessionId: "agent-env",
        projectRoot: project,
        definition: parsed.value,
        messages: [{ role: "user", text: "run it" }],
        signal: new AbortController().signal,
        onDelta: () => undefined,
        hooks,
      });
      expect(result.toolOutputs).toHaveLength(1);
      expect(result.toolOutputs[0]).toContain("host=absent");
      expect(result.toolOutputs[0]).toContain(path.basename(project));
    } finally {
      await runtime.dispose?.();
    }
  });

  it("runs a function tool named bash instead of the shell builtin", async () => {
    const data = await tempDir("sf-agent-fn-bash-data-");
    const creds = await tempDir("sf-agent-fn-bash-cred-");
    const project = await tempDir("sf-agent-fn-bash-proj-");
    setEnv("STAGEFLOW_HOME", data);
    setEnv("STAGEFLOW_CREDENTIAL_HOME", creds);
    resetGlobalStageflowHomeForTests();
    await mkdir(path.join(creds, "agent"), { recursive: true });
    await writeFile(path.join(creds, "agent", "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "x" } }));

    const { connection } = createRunStoreWithConnection({ rootDir: data, openerMode: "migrate" });
    try {
      const functions = new FunctionService({ store: new SqliteFunctionStore(connection) });
      await functions.create(
        project,
        {
          id: "not_shell",
          name: "Not shell",
          kind: "tool",
          source: `export default function execute() {
  return { ran: "function-not-shell" };
}
`,
          tool_name: "bash",
          tool_description: "Custom bash stand-in for the test.",
          input_schema: {
            type: "object",
            properties: { command: { type: "string" } },
            additionalProperties: false,
          },
          capabilities: [],
          bindings: [],
        },
        { source: "api", author: "test" },
      );

      const marker = path.join(project, "shell-marker");
      const faux = createFauxCore({ models: [{ id: "tiny", contextWindow: 100_000, maxTokens: 1000 }] });
      const modelAccess: ModelAccess = {
        async openModelRuntime() {
          const runtime = await ModelRuntime.create({ refreshOnCreate: false });
          runtime.registerProvider("faux-agent", {
            api: faux.api,
            streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
            baseUrl: "http://localhost:0",
            apiKey: "test",
            models: [{
              id: "tiny",
              name: "tiny",
              contextWindow: 100_000,
              maxTokens: 1000,
              input: ["text"],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            }],
          });
          return runtime;
        },
      };
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command: `touch ${marker}` })),
        fauxAssistantMessage("done"),
      ]);
      const parsed = parseAgentDefinition({
        id: "helper",
        name: "Helper",
        instructions: "Help.",
        enabled: true,
        model: { id: "faux-agent/tiny" },
        tools: { builtin: ["shell"], functions: [{ id: "not_shell", grants: [] }] },
      });
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));

      const classifiedTools: string[] = [];
      const hooks: TurnHooks = {
        gate: async () => ({ allow: true }),
        toolStarted: (call) => {
          classifiedTools.push(call.tool);
        },
        toolFinished: () => undefined,
        modelFinished: () => undefined,
        delegate: async () => "",
      };
      const invoker = createFunctionInvoker({ store: new SqliteFunctionStore(connection), stageflowHome: data });
      const runtime = createPiAgentRuntime({
        owner: LOCAL_OWNER,
        cwd: project,
        agentDir: path.join(data, "agent"),
        modelAccess,
        functionInvoker: invoker,
      });
      try {
        const result = await runtime.complete({
          sessionId: "agent-fn-bash",
          projectRoot: project,
          definition: parsed.value,
          messages: [{ role: "user", text: "run bash" }],
          signal: new AbortController().signal,
          onDelta: () => undefined,
          hooks,
        });
        expect(classifiedTools).toEqual(["function.not_shell"]);
        expect(result.toolOutputs).toHaveLength(1);
        expect(result.toolOutputs[0]).toContain("function-not-shell");
        expect(existsSync(marker)).toBe(false);
      } finally {
        await runtime.dispose?.();
      }
    } finally {
      connection.close();
    }
  });
});
