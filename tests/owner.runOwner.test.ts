import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { resolveStoreRoot } from "../src/runstore/paths.js";
import {
  applyPendingMigrations,
  CURRENT_SCHEMA_VERSION,
  STORE_MIGRATIONS,
} from "../src/runstore/sqlite/migrations/index.js";
import { RunManager } from "../src/runtime/runManager.js";
import { fireTrigger } from "../src/runtime/triggerRunner.js";
import { startUiServer } from "../src/server/http.js";
import { mcpCall } from "./helpers/mcpCall.js";
import { gatedAgent } from "./helpers/admissionAgents.js";
import { pipelinePath } from "./helpers/fixturePaths.js";
import { waitFor } from "./helpers/waitFor.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";

const fixtures = path.resolve("tests/fixtures");
const catalogRoot = fixtures;

const dirs: string[] = [];
const servers: Array<{ close: (cb: (err?: Error | null) => void) => void }> = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  resetGlobalStageflowHomeForTests();
  clearFindProjectRootCacheForTests();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function success() {
  return {
    type: "emit" as const,
    envelope: { status: "success" as const, summary: "ok", artifacts: [] },
  };
}

async function startHost(agent = scriptedFakeAgent([success(), success(), success()])) {
  const home = await mkdtemp(path.join(tmpdir(), "sf-owner-host-"));
  dirs.push(home);
  bindStageflowHomeForTests(home);
  const store = createRunStore({ rootDir: home });
  await store.ensureProject(LOCAL_OWNER, catalogRoot);
  const started = await startUiServer({
    agent,
    cwd: catalogRoot,
    rootDir: home,
    store,
    port: 0,
    uiDistDir: path.join(home, "missing-ui"),
    mcpStateless: true,
  });
  servers.push(started.server);
  const address = started.server.address();
  if (!address || typeof address === "string") throw new Error("expected a port");
  const base = `http://127.0.0.1:${address.port}`;
  return { home, base, store: started.store ?? store };
}

function ownerScopeFromDb(home: string, runId: string): string {
  const db = new Database(path.join(resolveStoreRoot(home), "state.db"), {
    readonly: true,
  });
  try {
    const row = db
      .prepare(`SELECT owner_scope FROM runs WHERE run_id = ?`)
      .get(runId) as { owner_scope: string };
    return row.owner_scope;
  } finally {
    db.close();
  }
}

describe("run owner_scope", () => {
  it("records local owner for a REST-started run", async () => {
    const host = await startHost();
    const response = await fetch(`${host.base}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "tasks/sample.task.yaml",
        pipeline: "pipelines/single.pipeline.yaml",
      }),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { runId: string };
    expect(ownerScopeFromDb(host.home, body.runId)).toBe("local");
    const meta = await host.store.readRunMeta(LOCAL_OWNER, body.runId);
    expect(meta.ownerScope).toBe("local");
    const detail = await fetch(`${host.base}/api/runs/${body.runId}`);
    const detailBody = await detail.text();
    expect(detailBody).not.toContain("ownerScope");
    expect(detailBody).not.toContain("owner_scope");
    await waitFor(async () => {
      const status = (await host.store.readRunMeta(LOCAL_OWNER, body.runId)).status;
      return status === "succeeded" || status === "failed";
    });
  });

  it("records local owner for an MCP-started run", async () => {
    const host = await startHost();
    const started = await mcpCall(host.base, "start_run", {
      pipeline: "pipelines/single.pipeline.yaml",
      task: { id: "mcp-owner", goal: "from mcp" },
    });
    expect(started.isError).toBe(false);
    const runId = started.payload.runId as string;
    expect(ownerScopeFromDb(host.home, runId)).toBe("local");
    expect(JSON.stringify(started.payload)).not.toContain("ownerScope");
    expect(JSON.stringify(started.payload)).not.toContain("owner_scope");
    await waitFor(async () => {
      const status = (await host.store.readRunMeta(LOCAL_OWNER, runId)).status;
      return status === "succeeded" || status === "failed";
    });
  });

  it("records local owner for a trigger-fired run", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-owner-trigger-"));
    dirs.push(home);
    const project = path.join(home, "project");
    await mkdir(path.join(project, "pipelines"), { recursive: true });
    await mkdir(path.join(project, "stages"), { recursive: true });
    await mkdir(path.join(project, "tasks"), { recursive: true });
    await mkdir(path.join(project, "triggers"), { recursive: true });
    await writeFile(
      path.join(project, "stageflow.yaml"),
      "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n",
    );
    await writeFile(
      path.join(project, "pipelines", "hello.pipeline.yaml"),
      "id: hello\nstages:\n  - id: clarify\n    uses: ../stages/clarify.yaml\n",
    );
    await writeFile(
      path.join(project, "stages", "clarify.yaml"),
      await readFile(path.join(fixtures, "stages", "clarify.yaml"), "utf8"),
    );
    await writeFile(
      path.join(project, "tasks", "my-task.task.yaml"),
      "id: my-task\ngoal: Say hello\n",
    );
    await writeFile(
      path.join(project, "triggers", "manual-hello-world.trigger.yaml"),
      await readFile(
        path.join(fixtures, "triggers", "manual-hello-world.trigger.yaml"),
        "utf8",
      ),
    );

    const store = createRunStore({ rootDir: home });
    const wireRoot = await store.ensureProject(LOCAL_OWNER, project);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([success()]),
      cwd: project,
      store,
    });
    const result = await fireTrigger("manual-hello-world", store, manager, {
      owner: LOCAL_OWNER,
      cwd: project,
      project_root: wireRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ownerScopeFromDb(home, result.runId)).toBe("local");
    await result.done;
  });

  it("dequeue after a simulated restart uses the stored owner", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-owner-dequeue-"));
    dirs.push(home);
    const store = createRunStore({ rootDir: home });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: gatedAgent(gate),
      store,
      cwd: fixtures,
      maxConcurrent: 1,
    });

    const first = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("single"),
      task: { id: "hold", goal: "hold" },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(manager.getActiveCount()).toBe(1);

    const queued = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("single"),
      task: { id: "queued", goal: "queued" },
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    expect(queued.queued).toBe(true);

    const db = new Database(path.join(resolveStoreRoot(home), "state.db"));
    db.prepare(`UPDATE runs SET owner_scope = ? WHERE run_id = ?`).run(
      "tenant-x",
      queued.runId,
    );
    // The run's pinned revision is stored under the owner that started it.
    db.prepare(`UPDATE catalog_revisions SET owner_scope = ?`).run("tenant-x");
    db.close();

    const tenant = ownerScope("tenant-x");
    expect((await store.readRunMeta(tenant, queued.runId)).ownerScope).toBe("tenant-x");
    await expect(store.readRunMeta(LOCAL_OWNER, queued.runId)).rejects.toThrow("Run not found");

    // A restarted Host rebuilds its queue from the stored rows, each under the owner stored on it.
    const seenOwners: string[] = [];
    const restarted = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([success()]),
      store,
      cwd: fixtures,
      maxConcurrent: 1,
      onBeforeQueuedMaterialize: async (runId) => {
        const owner = await store.readRunOwnerAllOwners(runId);
        if (owner !== undefined) seenOwners.push(owner.id);
      },
    });
    await restarted.reenqueuePersistedQueuedRuns();
    await waitFor(async () => {
      const m = await store.readRunMeta(tenant, queued.runId);
      return m.status === "succeeded" || m.status === "failed";
    });
    expect(seenOwners).toContain("tenant-x");
    expect(ownerScopeFromDb(home, queued.runId)).toBe("tenant-x");
    release();
    await first.done;
  });
});

describe("migration 033 run owner", () => {
  it("adds owner_scope on a fresh store", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-owner-fresh-"));
    dirs.push(root);
    const store = createRunStore({ rootDir: root });
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "p",
      taskYaml: "id: t\ngoal: g\n",
    });
    const meta = await store.readRunMeta(LOCAL_OWNER, created.runId);
    expect(meta.ownerScope).toBe("local");
    expect(ownerScopeFromDb(root, created.runId)).toBe("local");

    const db = new Database(path.join(resolveStoreRoot(root), "state.db"), {
      readonly: true,
    });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(
        CURRENT_SCHEMA_VERSION,
      );
      const col = (
        db.prepare(`PRAGMA table_info(runs)`).all() as { name: string }[]
      ).find((c) => c.name === "owner_scope");
      expect(col).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("backfills local on a store created at schema 32 (0.71.0)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-owner-v32-"));
    dirs.push(root);
    const storeRoot = resolveStoreRoot(root);
    await mkdir(storeRoot, { recursive: true });
    const dbPath = path.join(storeRoot, "state.db");
    const db = new Database(dbPath);
    const through32 = STORE_MIGRATIONS.filter((m) => m.version <= 32);
    applyPendingMigrations(db, { migrations: through32 });
    expect(db.pragma("user_version", { simple: true })).toBe(32);
    const cols = (
      db.prepare(`PRAGMA table_info(runs)`).all() as { name: string }[]
    ).map((c) => c.name);
    expect(cols).not.toContain("owner_scope");
    db.prepare(
      `INSERT INTO runs (run_id, pipeline_id, task_yaml, status, created_at, updated_at)
       VALUES ('legacy-1', 'p', 'id: t\ngoal: g\n', 'succeeded', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z')`,
    ).run();
    db.close();

    const store = createRunStore({
      rootDir: root,
      kind: "sqlite",
      openerMode: "migrate",
    });
    const meta = await store.readRunMeta(LOCAL_OWNER, "legacy-1");
    expect(meta.ownerScope).toBe("local");
    expect(ownerScopeFromDb(root, "legacy-1")).toBe("local");
  });
});
