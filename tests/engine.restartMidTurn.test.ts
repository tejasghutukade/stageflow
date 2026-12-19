import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type HostStores, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { attemptSessionPath } from "../src/runstore/workspaceLayout.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ASK_OPERATOR_TOOL_NAME, EMIT_STAGE_ENVELOPE_TOOL_NAME } from "../src/tools/stageToolNames.js";
import { withEnv } from "./helpers/withEnv.js";

const PROVIDER = "faux-restart";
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

async function project(): Promise<string> {
  const root = await scratch("sf-restart-turn-");
  await mkdir(path.join(root, "pipelines"));
  await mkdir(path.join(root, "stages"));
  await mkdir(path.join(root, "tasks"));
  await writeFile(
    path.join(root, "pipelines", "one.pipeline.yaml"),
    "id: one\nstages:\n  - id: hello\n    uses: ../stages/hello.yaml\n",
  );
  await writeFile(
    path.join(root, "stages", "hello.yaml"),
    [
      "id: hello",
      "gate_kinds:",
      "  - free_text",
      "system_prompt: Say hello.",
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
  await writeFile(path.join(root, "tasks", "sample.task.yaml"), "id: sample\ngoal: Say hello\n");
  return root;
}

/** Model access whose only provider is a scripted fake. Each Host gets its own, as a new process would. */
function fakeModelAccess(responses: FauxResponseStep[]) {
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
  faux.setResponses(responses);
  const modelAccess: ModelAccess = {
    async openModelRuntime() {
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
  return { faux, modelAccess };
}

const emit = () =>
  fauxAssistantMessage(
    fauxToolCall(EMIT_STAGE_ENVELOPE_TOOL_NAME, { status: "success", summary: "done", artifacts: [], payload: {} }),
  );

/** A model turn that never answers: the Host stops while the stage waits on it. */
const stalled = (): FauxResponseStep => () => new Promise(() => undefined);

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

async function startHost(rootDir: string, stores: Required<HostStores>, modelAccess: ModelAccess): Promise<StageflowHost> {
  const host = await createHost({
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
    stores,
    blobs: new MemoryBlobStore(),
    modelAccess,
  });
  cleanups.push(() => host.close());
  return host;
}

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

async function startOne(host: StageflowHost, rootDir: string) {
  const started = await host.manager.startRun({
    owner: LOCAL_OWNER,
    pipeline: path.join(rootDir, "pipelines", "one.pipeline.yaml"),
    task: path.join(rootDir, "tasks", "sample.task.yaml"),
    projectRoot: rootDir,
  });
  if (!started.ok) throw new Error(`start failed: ${started.reason}`);
  return started;
}

describe("next engine: a stage stopped mid model turn after a Host restart", () => {
  it("retries the interrupted turn on the new Host and the run succeeds", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await project();
      const workspaceRoot = await scratch("sf-restart-ws-");
      const stores = memoryStores(workspaceRoot);
      const first = fakeModelAccess([stalled()]);
      const hostA = await startHost(rootDir, stores, first.modelAccess);
      const started = await hostA.manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: path.join(rootDir, "pipelines", "one.pipeline.yaml"),
        task: path.join(rootDir, "tasks", "sample.task.yaml"),
        projectRoot: rootDir,
      });
      if (!started.ok) throw new Error(`start failed: ${started.reason}`);
      await poll(async () => first.faux.state.callCount === 1, "model turn starts");
      await hostA.close();

      const second = fakeModelAccess([emit()]);
      await startHost(rootDir, stores, second.modelAccess);
      await poll(async () => TERMINAL.has((await stores.run.readRun(LOCAL_OWNER, started.runId)).status), "run ends");
      const run = await stores.run.readRun(LOCAL_OWNER, started.runId);
      expect(run.status, JSON.stringify(run.stages)).toBe("succeeded");
      expect(second.faux.state.callCount).toBe(1);
      const events = await stores.run.listStageEvents(LOCAL_OWNER, started.runId, "hello", 1);
      expect(events.map((event) => event.event)).toContain("turn_retried_after_restart");
    });
  });

  it("closes a tool call the stop left open and the run succeeds", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await project();
      const stores = memoryStores(await scratch("sf-restart-ws-"));
      // The first Host is stopped while its bash call runs; that process would be gone.
      const first = fakeModelAccess([
        fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }),
        stalled(),
      ]);
      const hostA = await startHost(rootDir, stores, first.modelAccess);
      const started = await startOne(hostA, rootDir);
      await poll(async () => {
        const events = await stores.run.listStageEvents(LOCAL_OWNER, started.runId, "hello", 1);
        return events.some((event) => event.event === "tool_start");
      }, "bash call starts");
      await hostA.close();

      const second = fakeModelAccess([emit()]);
      await startHost(rootDir, stores, second.modelAccess);
      await poll(async () => TERMINAL.has((await stores.run.readRun(LOCAL_OWNER, started.runId)).status), "run ends");
      const run = await stores.run.readRun(LOCAL_OWNER, started.runId);
      expect(run.status, JSON.stringify(run.stages)).toBe("succeeded");
      const events = await stores.run.listStageEvents(LOCAL_OWNER, started.runId, "hello", 1);
      expect(events).toContainEqual(expect.objectContaining({ event: "turn_retried_after_restart", from: "tool_call" }));
    });
  });
});
