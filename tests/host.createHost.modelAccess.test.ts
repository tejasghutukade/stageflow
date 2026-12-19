import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import {
  createHost,
  CreateHostError,
  createPiStagePort,
  type HostStores,
  type StageflowHost,
} from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import type { ModelAccess, OpenModelRuntimeInput } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { PipelineValidationError } from "../src/runtime/pipelineValidationError.js";
import { resolveHostCapabilities } from "../src/server/hostCapabilities.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ASK_OPERATOR_TOOL_NAME, EMIT_STAGE_ENVELOPE_TOOL_NAME } from "../src/tools/stageToolNames.js";
import { withEnv } from "./helpers/withEnv.js";

const PROVIDER = "faux-embedded";
const MODEL = "stage-model";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A project with one pipeline of one stage on the fake provider, which no local credential knows. */
async function project(pipelineExtra = "", manifest?: string): Promise<string> {
  const root = await scratch("sf-host-model-access-");
  if (manifest !== undefined) await writeFile(path.join(root, "stageflow.yaml"), manifest);
  await mkdir(path.join(root, "pipelines"));
  await mkdir(path.join(root, "stages"));
  await mkdir(path.join(root, "tasks"));
  await writeFile(
    path.join(root, "pipelines", "one.pipeline.yaml"),
    `id: one\n${pipelineExtra}stages:\n  - id: work\n    uses: ../stages/work.yaml\n`,
  );
  await writeFile(
    path.join(root, "stages", "work.yaml"),
    [
      "id: work",
      "gate_kinds:",
      "  - free_text",
      "system_prompt: Do the work.",
      `model: ${PROVIDER}/${MODEL}`,
      "io:",
      "  input:",
      "    schema:",
      "      type: object",
      "  output:",
      "    schema:",
      "      type: object",
      "",
    ].join("\n"),
  );
  await writeFile(path.join(root, "tasks", "sample.task.yaml"), "id: sample\ngoal: Do one thing\n");
  return root;
}

/** Model access that counts every open and serves a runtime whose only provider is a scripted fake. */
function spyModelAccess() {
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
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
        models: [
          {
            id: MODEL,
            name: MODEL,
            contextWindow: 100_000,
            maxTokens: 1000,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      });
      return runtime;
    },
  };
  return { faux, opened, modelAccess, stageOpens: () => opened.filter((o) => o.purpose === "stage").length };
}

const emit = () =>
  fauxAssistantMessage(
    fauxToolCall(EMIT_STAGE_ENVELOPE_TOOL_NAME, { status: "success", summary: "done", artifacts: [], payload: {} }),
  );

function memoryStores(workspaceRoot: string): Required<HostStores> {
  const run = new MemoryRunStore({ workspaceRoot });
  return {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions: run.revisions,
    timers: new MemoryTimerStore(),
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
  };
}

async function startHost(rootDir: string, options: Parameters<typeof createHost>[0]): Promise<StageflowHost> {
  const host = await createHost({
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
    ...options,
  });
  cleanups.push(() => host.close());
  return host;
}

async function startRun(host: StageflowHost, rootDir: string) {
  return host.manager.startRun({
    owner: LOCAL_OWNER,
    pipeline: path.join(rootDir, "pipelines", "one.pipeline.yaml"),
    task: path.join(rootDir, "tasks", "sample.task.yaml"),
    projectRoot: rootDir,
  });
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

for (const engine of ["legacy", "next"] as const) {
  describe(`createHost({ modelAccess }) on its Pi stages (${engine} engine)`, () => {
    const env = { SF_ENGINE: engine === "next" ? "next" : undefined };

    it("makes every stage model call through the injected ModelAccess", async () => {
      await withEnv(env, async () => {
        const rootDir = await project();
        const spy = spyModelAccess();
        spy.faux.setResponses([emit()]);
        const stores = memoryStores(await scratch("sf-host-ws-"));
        const host = await startHost(rootDir, { stores, blobs: new MemoryBlobStore(), modelAccess: spy.modelAccess });
        const started = await startRun(host, rootDir);
        if (!started.ok) throw new Error(`start failed: ${started.reason}`);
        await poll(async () => TERMINAL.has((await stores.run.readRun(LOCAL_OWNER, started.runId)).status), "run ends");
        const run = await stores.run.readRun(LOCAL_OWNER, started.runId);
        expect(run.status, JSON.stringify(run.stages)).toBe("succeeded");
        expect(spy.stageOpens()).toBeGreaterThan(0);
        expect(spy.faux.state.callCount).toBe(1);
      });
    });

    it("still uses the injected ModelAccess after a waiting stage is answered", async () => {
      await withEnv(env, async () => {
        const rootDir = await project();
        const spy = spyModelAccess();
        spy.faux.setResponses([
          fauxAssistantMessage(
            fauxToolCall(ASK_OPERATOR_TOOL_NAME, { kind: "free_text", id: "prompt-1", message: "Which module?" }),
          ),
          emit(),
        ]);
        const stores = memoryStores(await scratch("sf-host-ws-"));
        const host = await startHost(rootDir, { stores, blobs: new MemoryBlobStore(), modelAccess: spy.modelAccess });
        const started = await startRun(host, rootDir);
        if (!started.ok) throw new Error(`start failed: ${started.reason}`);
        await poll(
          async () => (await stores.run.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "waiting_for_input",
          "stage waits for input",
        );
        expect(spy.faux.state.callCount).toBe(1);
        const answer = await fetch(`${host.url}/api/runs/${started.runId}/stages/work/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ promptId: "prompt-1", kind: "free_text", text: "payments" }),
        });
        expect(answer.status).toBe(202);
        await poll(async () => TERMINAL.has((await stores.run.readRun(LOCAL_OWNER, started.runId)).status), "run ends");
        const run = await stores.run.readRun(LOCAL_OWNER, started.runId);
        expect(run.status, JSON.stringify(run.stages)).toBe("succeeded");
        expect(spy.faux.state.callCount).toBe(2);
        expect(spy.opened.every((o) => o.binding === undefined)).toBe(true);
      });
    });
  });
}

describe("createHost with injected stores or model access keeps stages out of the stage worker", () => {
  it("fails at createHost when STAGEFLOW_STAGE_EXECUTION=process", async () => {
    const rootDir = await project();
    await withEnv({ STAGEFLOW_STAGE_EXECUTION: "process" }, async () => {
      await expect(
        startHost(rootDir, { stores: memoryStores(await scratch("sf-host-ws-")), blobs: new MemoryBlobStore() }),
      ).rejects.toBeInstanceOf(CreateHostError);
      await expect(startHost(rootDir, { modelAccess: spyModelAccess().modelAccess })).rejects.toThrow(
        /STAGEFLOW_STAGE_EXECUTION=process/,
      );
    });
  });

  it("fails at createHost when options.env sets STAGEFLOW_STAGE_EXECUTION=process", async () => {
    const rootDir = await project();
    await expect(
      startHost(rootDir, {
        modelAccess: spyModelAccess().modelAccess,
        env: { ...process.env, STAGEFLOW_STAGE_EXECUTION: "process" },
      }),
    ).rejects.toBeInstanceOf(CreateHostError);
    expect(resolveHostCapabilities().find((c) => c.id === "agent_backend:claude")?.available).toBe(true);
  });

  it("keeps Claude and Cursor on offer for a Host with nothing injected", async () => {
    await startHost(await project(), {});
    for (const id of ["agent_backend:claude", "model_provider:cursor"]) {
      expect(resolveHostCapabilities().find((c) => c.id === id)?.available).toBe(true);
    }
  });

  it("releases the claim when the Host fails to start", async () => {
    const rootDir = await project();
    const first = await startHost(rootDir, {});
    await expect(
      createHost({
        rootDir,
        cwd: rootDir,
        listen: { port: first.port },
        uiDistDir: path.join(rootDir, "no-ui"),
        modelAccess: spyModelAccess().modelAccess,
      }),
    ).rejects.toThrow();
    expect(resolveHostCapabilities().find((c) => c.id === "agent_backend:claude")?.available).toBe(true);
  });

  it("refuses a Claude stage with stage.capability_unavailable and offers the worker again once closed", async () => {
    const rootDir = await project("agent: claude\n");
    const stores = memoryStores(await scratch("sf-host-ws-"));
    const host = await startHost(rootDir, { stores, blobs: new MemoryBlobStore() });
    const caps = resolveHostCapabilities();
    for (const id of ["agent_backend:claude", "model_provider:cursor"]) {
      expect(caps.find((c) => c.id === id)).toEqual({ id, available: false, reason: "not_configured" });
    }
    const reason = await startRun(host, rootDir).then(
      (started) => JSON.stringify(started),
      (error: unknown) => {
        if (!(error instanceof PipelineValidationError)) throw error;
        return JSON.stringify(error.result);
      },
    );
    expect(reason).toContain("stage.capability_unavailable");
    expect(reason).toContain("agent_backend:claude");
    expect(reason).toContain("stage worker");
    await host.close();
    expect(resolveHostCapabilities().find((c) => c.id === "agent_backend:claude")?.available).toBe(true);
  });
});

describe("createHost({ modelAccess }) beyond the default port", () => {
  async function runToEnd(host: StageflowHost, stores: Required<HostStores>, rootDir: string) {
    const started = await startRun(host, rootDir);
    if (!started.ok) throw new Error(`start failed: ${started.reason}`);
    await poll(async () => TERMINAL.has((await stores.run.readRun(LOCAL_OWNER, started.runId)).status), "run ends");
    return stores.run.readRun(LOCAL_OWNER, started.runId);
  }

  it("runs a pipeline's `agent: pi` stages on the injected ModelAccess under a manifest `agent: claude`", async () => {
    const rootDir = await project("agent: pi\n", "version: 1\nagent: claude\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n");
    const spy = spyModelAccess();
    spy.faux.setResponses([emit()]);
    const stores = memoryStores(await scratch("sf-host-ws-"));
    const host = await startHost(rootDir, { stores, blobs: new MemoryBlobStore(), modelAccess: spy.modelAccess });
    const run = await runToEnd(host, stores, rootDir);
    expect(run.status, JSON.stringify(run.stages)).toBe("succeeded");
    expect(spy.stageOpens()).toBeGreaterThan(0);
    expect(spy.faux.state.callCount).toBe(1);
  });

  it("runs stages on a caller's createPiStagePort({ modelAccess }) from stageflow/host", async () => {
    const rootDir = await project();
    const spy = spyModelAccess();
    spy.faux.setResponses([emit()]);
    const stores = memoryStores(await scratch("sf-host-ws-"));
    const host = await startHost(rootDir, {
      stores,
      blobs: new MemoryBlobStore(),
      modelAccess: spy.modelAccess,
      agent: createPiStagePort({ modelAccess: spy.modelAccess }),
    });
    const run = await runToEnd(host, stores, rootDir);
    expect(run.status, JSON.stringify(run.stages)).toBe("succeeded");
    expect(spy.faux.state.callCount).toBe(1);
  });
});

