import { chmod, cp, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StagePort } from "../src/agent/port.js";
import { agentProjectKey } from "../src/agents/store.js";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, CreateHostError, type HostStores, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { withEnv } from "./helpers/withEnv.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function chmodTree(dir: string, dirMode: number, fileMode: number): Promise<void> {
  await chmod(dir, dirMode);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) await chmodTree(child, dirMode, fileMode);
    else await chmod(child, fileMode);
  }
}

/** A project root holding the fixture catalog, made read-only. */
async function readOnlyProject(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-host-ro-"));
  for (const dir of ["pipelines", "stages", "tasks"]) {
    await cp(path.join(FIXTURES_ROOT, dir), path.join(root, dir), { recursive: true });
  }
  await chmodTree(root, 0o555, 0o444);
  cleanups.push(async () => {
    await chmodTree(root, 0o755, 0o644);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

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

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startHost(stores: HostStores, agent: StagePort, rootDir: string): Promise<StageflowHost> {
  const host = await createHost({
    stores,
    blobs: new MemoryBlobStore(),
    agent,
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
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

async function sqliteFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (/\.db(-wal|-shm|-journal)?$/.test(entry.name)) found.push(path.relative(dir, child));
    }
  };
  await walk(dir);
  return found;
}

async function startRun(host: StageflowHost, rootDir: string, pipeline: string): Promise<string> {
  const started = await host.manager.startRun({
    owner: LOCAL_OWNER,
    pipeline: path.join(rootDir, "pipelines", `${pipeline}.pipeline.yaml`),
    task: path.join(rootDir, "tasks", "sample.task.yaml"),
    projectRoot: rootDir,
  });
  if (!started.ok) throw new Error(`start failed: ${started.reason}`);
  return started.runId;
}

describe("createHost on in-memory kernel stores with SF_ENGINE=next", () => {
  it("runs a linear pipeline, a fan-out/join and a gate with no SQLite file and a read-only rootDir", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await readOnlyProject();
      const stores = memoryStores(await scratch("sf-host-ws-"));
      const prompt: AskOperatorPrompt = { kind: "free_text", id: "prompt-1", message: "Name the module" };
      const agent = stageKeyedAgent({
        clarify: [
          { type: "emit", envelope: okEnvelope("clarify") },
          { type: "emit", envelope: okEnvelope("clarify") },
          { type: "wait_then_emit", waitRequests: [prompt], envelope: okEnvelope("clarify") },
        ],
        "design-doc": [{ type: "emit", envelope: okEnvelope("design-doc") }],
        "implementation-plan": [{ type: "emit", envelope: okEnvelope("implementation-plan") }],
        research: [{ type: "emit", envelope: okEnvelope("research") }],
        validation: [{ type: "emit", envelope: okEnvelope("validation") }],
        synthesize: [{ type: "emit", envelope: okEnvelope("synthesize") }],
      });
      const host = await startHost(stores, agent, rootDir);
      const store = stores.run!;

      const linear = await startRun(host, rootDir, "route-linear");
      await poll(async () => (await store.readRun(LOCAL_OWNER, linear)).status === "succeeded", "linear run");
      expect((await store.readRunMeta(LOCAL_OWNER, linear)).engine).toBe("next");
      expect((await stores.runEvents!.read(LOCAL_OWNER, linear)).map((item) => item.event.type)).toContain("RunStarted");

      const diamond = await startRun(host, rootDir, "diamond-fan-in");
      await poll(async () => (await store.readRun(LOCAL_OWNER, diamond)).status === "succeeded", "fan-out/join run");
      expect((await store.readRun(LOCAL_OWNER, diamond)).stages.map((stage) => [stage.stage_id, stage.status]).sort()).toEqual([
        ["clarify", "succeeded"],
        ["research", "succeeded"],
        ["synthesize", "succeeded"],
        ["validation", "succeeded"],
      ]);

      const gated = await startRun(host, rootDir, "single");
      await poll(
        async () => (await store.readRun(LOCAL_OWNER, gated)).stages[0]?.status === "waiting_for_input",
        "gate opens",
      );
      const answer = await fetch(`${host.url}/api/runs/${gated}/stages/clarify/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ promptId: "prompt-1", kind: "free_text", text: "payments" }),
      });
      expect(answer.status).toBe(202);
      await poll(async () => (await store.readRun(LOCAL_OWNER, gated)).status === "succeeded", "gated run");

      expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
      expect(await sqliteFiles(rootDir)).toEqual([]);
      expect((await stat(rootDir)).mode & 0o777).toBe(0o555);
    });
  });

  it("resumes a run from its events on a new Host over the same stores without running a stage twice", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await readOnlyProject();
      const stores = memoryStores(await scratch("sf-host-ws-"));
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      cleanups.push(async () => releaseFirst());
      const firstOpens = new Map<string, number>();
      const firstAgent: StagePort = {
        openStage(input) {
          firstOpens.set(input.stage.id, (firstOpens.get(input.stage.id) ?? 0) + 1);
          const handle = scriptedFakeAgent([{ type: "emit", envelope: okEnvelope(input.stage.id) }]).openStage(input);
          if (input.stage.id !== "design-doc") return handle;
          return {
            stageId: handle.stageId,
            async next() {
              await firstHeld;
              return handle.next();
            },
            deliverAnswer: (answer) => handle.deliverAnswer(answer),
            close: (options) => handle.close(options),
          };
        },
      };
      const first = await startHost(stores, firstAgent, rootDir);
      const runId = await startRun(first, rootDir, "route-linear");
      const store = stores.run!;
      await poll(
        async () => (await store.readRun(LOCAL_OWNER, runId)).stages.find((stage) => stage.stage_id === "design-doc")?.status === "running",
        "design-doc starts",
      );
      await first.close();
      expect((await store.readRunMeta(LOCAL_OWNER, runId)).status).toBe("running");

      const second = stageKeyedAgent({
        "design-doc": [{ type: "emit", envelope: okEnvelope("design-doc") }],
        "implementation-plan": [{ type: "emit", envelope: okEnvelope("implementation-plan") }],
      });
      await startHost(stores, second, rootDir);
      await poll(async () => (await store.readRun(LOCAL_OWNER, runId)).status === "succeeded", "resumed run");
      releaseFirst();
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(firstOpens.get("clarify")).toBe(1);
      expect(second.openCounts.get("clarify")).toBeUndefined();
      expect(second.openCounts.get("implementation-plan")).toBe(1);
      expect(firstOpens.get("implementation-plan")).toBeUndefined();
      expect(await store.listStageExecutions(LOCAL_OWNER, runId, "clarify")).toHaveLength(1);
      expect(await store.listStageExecutions(LOCAL_OWNER, runId, "implementation-plan")).toHaveLength(1);
      const events = await stores.runEvents!.read(LOCAL_OWNER, runId);
      expect(events.filter((item) => item.event.type === "RunStarted")).toHaveLength(1);
      expect((await store.readRun(LOCAL_OWNER, runId)).status).toBe("succeeded");
    });
  });

  it("refuses an injected run store with no event log when SF_ENGINE=next", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      await expect(
        createHost({ stores: { run: new MemoryRunStore() }, agent: scriptedFakeAgent([]), listen: { port: 0 } }),
      ).rejects.toBeInstanceOf(CreateHostError);
    });
  });
});

describe("createHost functions on an in-memory run store", () => {
  it("creates, tests and lists the history of a function with no SQLite file", async () => {
    const rootDir = await scratch("sf-host-fn-");
    const stores = memoryStores(await scratch("sf-host-fn-ws-"));
    const host = await startHost(stores, scriptedFakeAgent([]), rootDir);
    const call = async (method: string, pathname: string, body?: unknown) => {
      const response = await fetch(`${host.url}${pathname}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    const created = await call("POST", "/api/functions", {
      definition: {
        id: "score",
        name: "Score",
        kind: "verification",
        source: "export default function execute() { return { passed: true, message: 'ok' }; }\n",
      },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: "score", revision: 1 });
    expect((await stores.run!.functions.getDefinition(LOCAL_OWNER, agentProjectKey(rootDir), "score"))?.currentRevision).toBe(1);

    const tested = await call("POST", "/api/functions/score/test", {});
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, kind: "test" });

    const history = await call("GET", "/api/functions/score/invocations");
    expect(history.status).toBe(200);
    expect((history.body.invocations as Array<{ kind: string }>).map((row) => row.kind)).toEqual(["test"]);
    expect(await sqliteFiles(rootDir)).toEqual([]);
  });
});

