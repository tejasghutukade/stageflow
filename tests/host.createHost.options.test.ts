import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { ARTIFACT_BLOBS_CONFLICT, artifactBlobStore, claimArtifactBlobStore } from "../src/artifacts/store.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRevisionStore } from "../src/catalog/memoryRevisionStore.js";
import { createHost, CreateHostError, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import type { ModelAccess, OpenModelRuntimeInput } from "../src/models/modelAccess.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { sqliteConnectionFromStore } from "../src/runstore/createStore.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import type { RunMeta } from "../src/runstore/port.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startUiServer } from "../src/server/http.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";

const TOKEN = "embed-test-token-0123456789abcdef-0123456789";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-host-opts-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function start(options: Parameters<typeof createHost>[0]): Promise<StageflowHost> {
  const host = await createHost({
    agent: scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("clarify") }]),
    cwd: FIXTURES_ROOT,
    rootDir: FIXTURES_ROOT,
    listen: { port: 0 },
    uiDistDir: path.join(await scratch(), "no-ui"),
    ...options,
  });
  cleanups.push(() => host.close());
  return host;
}

async function poll(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A run store whose methods touch a JavaScript private field, as a caller's own class might. */
class PrivateFieldRunStore extends MemoryRunStore {
  #metaReads = 0;
  override async readRunMeta(owner: OwnerScope, runId: string): Promise<RunMeta> {
    this.#metaReads += 1;
    return super.readRunMeta(owner, runId);
  }
  get metaReads(): number {
    return this.#metaReads;
  }
}

/** Counts the calls made on a store, method by method. */
function counted<T extends object>(target: T): { store: T; calls: string[] } {
  const calls: string[] = [];
  const store = new Proxy(target, {
    get(inner, prop) {
      const value: unknown = Reflect.get(inner, prop, inner);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(inner, args);
      };
    },
  });
  return { store, calls };
}

describe("createHost control tokens", () => {
  it("enforces injected controlTokens on the API and /mcp", async () => {
    const host = await start({ controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: TOKEN }) });
    expect((await fetch(`${host.url}/api/runs`)).status).toBe(401);
    expect((await fetch(host.mcpUrl, { method: "POST", body: "{}" })).status).toBe(401);
    const authed = await fetch(`${host.url}/api/runs`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(authed.status).toBe(200);
  });

  it("names no token file in the auth hint when the embedder passed the tokens or the env", async () => {
    const injected = await start({ controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: TOKEN }) });
    expect(await (await fetch(`${injected.url}/api/auth-hint`)).json()).toEqual({ tokenFile: null, source: "operator" });
    const fromEnv = await start({ env: { ...process.env, STAGEFLOW_CONTROL_TOKEN: TOKEN } });
    expect(await (await fetch(`${fromEnv.url}/api/auth-hint`)).json()).toEqual({ tokenFile: null, source: "env" });
  });

  it("reads the control token and allowed hosts from options.env", async () => {
    const host = await start({ env: { ...process.env, STAGEFLOW_CONTROL_TOKEN: TOKEN } });
    expect(process.env.STAGEFLOW_CONTROL_TOKEN).toBeUndefined();
    expect((await fetch(`${host.url}/api/runs`)).status).toBe(401);
    const authed = await fetch(`${host.url}/api/runs`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(authed.status).toBe(200);
  });
});

describe("createHost injected services", () => {
  it("opens model runtimes through the injected ModelAccess", async () => {
    const opened: OpenModelRuntimeInput[] = [];
    const modelAccess: ModelAccess = {
      async openModelRuntime(input) {
        opened.push(input);
        return undefined;
      },
    };
    const host = await start({ modelAccess });
    expect((await fetch(`${host.url}/api/models`)).status).toBe(200);
    await poll(() => opened.length > 0, "catalog opens a model runtime");
    expect(opened[0]?.purpose).toBe("catalog");
  });

  it("drives timers from the injected TimerStore", async () => {
    const timers = counted(new MemoryTimerStore());
    const run = new MemoryRunStore({ workspaceRoot: await scratch() });
    await start({ stores: { run, timers: timers.store, inboundEvents: new MemoryInboundEventStore() } });
    await poll(() => timers.calls.length > 0, "the timer driver uses the injected store");
  });

  it("wires injected timer and inbound stores into the Host bootstrap", async () => {
    const timerStore = new MemoryTimerStore();
    const inboundEvents = new MemoryInboundEventStore();
    const started = await startUiServer({
      agent: scriptedFakeAgent([]),
      cwd: FIXTURES_ROOT,
      rootDir: FIXTURES_ROOT,
      store: new MemoryRunStore({ workspaceRoot: await scratch() }),
      timerStore,
      inboundEvents,
      port: 0,
      uiDistDir: path.join(await scratch(), "no-ui"),
    });
    cleanups.push(
      () => new Promise<void>((resolve) => started.server.close(() => resolve())),
    );
    expect(started.boot.timers?.store).toBe(timerStore);
    expect(started.boot.inboundEvents).toBe(inboundEvents);
  });

  it("runs on a run store with private fields beside a separate revision store", async () => {
    const run = new PrivateFieldRunStore({ workspaceRoot: await scratch() });
    const revisions = new MemoryRevisionStore();
    const host = await start({ stores: { run, revisions } });
    const started = await host.manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: SINGLE_PIPELINE,
      task: SAMPLE_TASK,
      projectRoot: FIXTURES_ROOT,
    });
    if (!started.ok) throw new Error(started.reason);
    await poll(async () => (await host.store.readRun(LOCAL_OWNER, started.runId)).status === "succeeded", "run succeeds");
    expect(run.metaReads).toBeGreaterThan(0);
    const hash = (await host.store.readRunMeta(LOCAL_OWNER, started.runId)).catalog_revision;
    expect(hash).toBeTruthy();
    expect(await revisions.getPipelineRevision(LOCAL_OWNER, hash!)).toBeDefined();
    expect(await run.revisions.getPipelineRevision(LOCAL_OWNER, hash!)).toBeUndefined();
  });
});

describe("createHost close", () => {
  it("closes the SQLite run store it opened itself", async () => {
    const host = await start({});
    const connection = sqliteConnectionFromStore(host.store);
    expect(connection?.open).toBe(true);
    await host.close();
    expect(connection?.open).toBe(false);
  });

  it("leaves an injected run store open", async () => {
    const run = new MemoryRunStore({ workspaceRoot: await scratch() });
    let closed = false;
    run.close = async () => {
      closed = true;
    };
    const host = await start({ stores: { run } });
    await host.close();
    expect(closed).toBe(false);
  });
});

describe("artifact blob store per process", () => {
  it("keeps a shared store until its last holder releases, and releases once per claim", () => {
    const blobs = new MemoryBlobStore();
    const first = claimArtifactBlobStore(blobs);
    const second = claimArtifactBlobStore(blobs);
    first();
    first();
    expect(artifactBlobStore()).toBe(blobs);
    second();
    expect(artifactBlobStore()).not.toBe(blobs);
  });

  it("refuses a claim that differs from a held one, including the local directory", () => {
    const blobs = new MemoryBlobStore();
    const held = claimArtifactBlobStore(blobs);
    try {
      expect(() => claimArtifactBlobStore(new MemoryBlobStore())).toThrow(ARTIFACT_BLOBS_CONFLICT);
      expect(() => claimArtifactBlobStore(undefined)).toThrow(ARTIFACT_BLOBS_CONFLICT);
    } finally {
      held();
    }
    const local = claimArtifactBlobStore(undefined);
    try {
      expect(() => claimArtifactBlobStore(blobs)).toThrow(ARTIFACT_BLOBS_CONFLICT);
    } finally {
      local();
    }
  });

  it("refuses a Host without blobs while another Host injected one", async () => {
    const run = () => new MemoryRunStore({ workspaceRoot: path.join(tmpdir(), `sf-host-opts-${Math.random()}`) });
    await start({ stores: { run: run() }, blobs: new MemoryBlobStore() });
    await expect(start({ stores: { run: run() } })).rejects.toBeInstanceOf(CreateHostError);
  });
});
