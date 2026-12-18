import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StagePort } from "../src/agent/port.js";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { parseBlobKey } from "../src/blobs/blobKey.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type HostStores, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function project(): Promise<string> {
  const root = await scratch("sf-host-art-");
  for (const dir of ["pipelines", "stages", "tasks"]) {
    await cp(path.join(FIXTURES_ROOT, dir), path.join(root, dir), { recursive: true });
  }
  return root;
}

function memoryStores(workspaceRoot: string, artifacts?: MemoryArtifactStore): HostStores {
  const run = new MemoryRunStore({ workspaceRoot });
  return {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions: run.revisions,
    timers: new MemoryTimerStore(),
    inboundEvents: new MemoryInboundEventStore(),
    ...(artifacts !== undefined ? { artifacts } : {}),
  };
}

async function startHost(stores: HostStores, blobs: MemoryBlobStore, rootDir: string, agent: StagePort = scriptedFakeAgent([])): Promise<StageflowHost> {
  const host = await createHost({
    stores,
    blobs,
    agent,
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
  });
  cleanups.push(() => host.close());
  return host;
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

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function publishNote(host: StageflowHost, rootDir: string, id: string): Promise<Response> {
  return fetch(`${host.url}/api/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      owner: { kind: "stage", pipeline: "sales", stage: "summarize" },
      project_root: rootDir,
      id,
      kind: "static.markdown",
      title: "Injected note",
      content: "# kept in the injected stores",
    }),
  });
}

describe("createHost with injected run and artifact stores", () => {
  it("publishes, lists and serves an artifact without SQLite", async () => {
    const rootDir = await project();
    const artifacts = new MemoryArtifactStore();
    const blobs = new MemoryBlobStore();
    const stores = memoryStores(await scratch("sf-host-art-ws-"), artifacts);
    const host = await startHost(stores, blobs, rootDir);
    await stores.run!.ensureProject(LOCAL_OWNER, rootDir);

    const published = await publishNote(host, rootDir, "injected-note");
    expect(published.status, await published.clone().text()).toBe(200);

    const list = await fetch(`${host.url}/api/artifacts?project_root=${encodeURIComponent(rootDir)}`);
    expect(list.status).toBe(200);
    const page = (await list.json()) as { artifacts: Array<{ id: string }> };
    expect(page.artifacts.map((row) => row.id)).toContain("injected-note");

    const content = await fetch(
      `${host.url}/api/artifacts/${encodeURIComponent("stage:sales:summarize")}/injected-note/content?project_root=${encodeURIComponent(rootDir)}`,
    );
    expect(content.status).toBe(200);
    expect(await content.text()).toContain("kept in the injected stores");

    const rows = await artifacts.listPage(LOCAL_OWNER, { sort: "updated", order: "desc", limit: 10 });
    expect(rows.map((row) => row.id)).toEqual(["injected-note"]);
    expect((await blobs.list(LOCAL_OWNER, parseBlobKey("artifacts"))).keys.length).toBeGreaterThan(0);
    expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
    expect(await sqliteFiles(rootDir)).toEqual([]);
  });

  it("indexes an artifact a stage publishes in the injected store", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await project();
      const artifacts = new MemoryArtifactStore();
      const stores = memoryStores(await scratch("sf-host-art-ws-"), artifacts);
      const published: string[] = [];
      const agent: StagePort = {
        openStage(input) {
          const handle = scriptedFakeAgent([{ type: "emit", envelope: okEnvelope(input.stage.id) }]).openStage(input);
          return {
            stageId: handle.stageId,
            async next() {
              const result = await input.publishArtifact!({
                id: "weekly-note",
                kind: "static.markdown",
                title: "Weekly note",
                bytes: Buffer.from("# from the stage"),
              });
              published.push(result.key);
              return handle.next();
            },
            deliverAnswer: (answer) => handle.deliverAnswer(answer),
            close: (options) => handle.close(options),
          };
        },
      };
      const host = await startHost(stores, new MemoryBlobStore(), rootDir, agent);
      await stores.run!.ensureProject(LOCAL_OWNER, rootDir);
      const started = await host.manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: path.join(rootDir, "pipelines", "publish-note.pipeline.yaml"),
        task: path.join(rootDir, "tasks", "sample.task.yaml"),
        projectRoot: rootDir,
      });
      if (!started.ok) throw new Error(`start failed: ${started.reason}`);
      await poll(async () => ["succeeded", "failed"].includes((await stores.run!.readRun(LOCAL_OWNER, started.runId)).status), "publish run");
      expect((await stores.run!.readRun(LOCAL_OWNER, started.runId)).status).toBe("succeeded");

      expect(published).toHaveLength(1);
      const rows = await artifacts.listPage(LOCAL_OWNER, { sort: "updated", order: "desc", limit: 10 });
      expect(rows.map((row) => [row.id, row.source_run_id])).toEqual([["weekly-note", started.runId]]);
      expect(await artifacts.listAttemptPublishKeys(LOCAL_OWNER, { runId: started.runId, stageId: "publish-note", attempt: 1 })).toHaveLength(1);
      expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
    });
  });

  it("keeps artifacts in memory when only the run store is injected, and says so once at start", async () => {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return write(chunk, ...(rest as []));
    });
    const rootDir = await project();
    const stores = memoryStores(await scratch("sf-host-art-ws-"));
    const host = await startHost(stores, new MemoryBlobStore(), rootDir);
    await stores.run!.ensureProject(LOCAL_OWNER, rootDir);

    const published = await publishNote(host, rootDir, "memory-note");
    expect(published.status, await published.clone().text()).toBe(200);
    const read = await fetch(
      `${host.url}/api/artifacts/${encodeURIComponent("stage:sales:summarize")}/memory-note?project_root=${encodeURIComponent(rootDir)}`,
    );
    expect(read.status).toBe(200);
    expect(lines.filter((line) => line.includes("artifact.store_memory"))).toHaveLength(1);
    expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
  });
});
