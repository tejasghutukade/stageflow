import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { OwnerRoots } from "../src/agents/ownerRoots.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  agentDefinition,
  caller,
  mcpAs,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

const previousHome = process.env.STAGEFLOW_HOME;
const previousStateless = process.env.STAGEFLOW_MCP_STATELESS;

beforeEach(async () => {
  process.env.STAGEFLOW_HOME = await realpath(await scratch("sf-conf-home-"));
  process.env.STAGEFLOW_MCP_STATELESS = "1";
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  await runCleanups();
  if (previousHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = previousHome;
  if (previousStateless === undefined) delete process.env.STAGEFLOW_MCP_STATELESS;
  else process.env.STAGEFLOW_MCP_STATELESS = previousStateless;
  resetGlobalStageflowHomeForTests();
});

const IO = "    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n";
const STAGE_BODY = { id: "work", system_prompt: "x", model: "anthropic/claude-sonnet-4-5", io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } } };

async function seed(root: string, tag: string): Promise<void> {
  const files: Record<string, string> = {
    "stageflow.yaml": 'version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n  patterns:\n    pipeline: "*.pipeline.yaml"\n    task: "*.task.yaml"\n',
    [`pipelines/${tag}-pipe.pipeline.yaml`]: `id: ${tag}-pipe\nstages:\n  - id: work\n    system_prompt: Secret prompt of ${tag}.\n    model: anthropic/claude-sonnet-4-5\n${IO}`,
    [`tasks/${tag}-task.task.yaml`]: `id: ${tag}-task\ngoal: Secret goal of ${tag}\n`,
  };
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
}

async function host() {
  const hostRoot = await project("sf-conf-host-");
  await seed(hostRoot, "host");
  const base = await realpath(await scratch("sf-conf-owners-"));
  const rootA = path.join(base, "alice");
  const rootB = path.join(base, "bob");
  await seed(rootA, "alice");
  await seed(rootB, "bob");
  const running = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
  const asAlice = caller(running, ALICE);
  const asBob = caller(running, BOB);
  expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
  expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
  return { running, hostRoot, base, rootA, rootB, asAlice, asBob, asHost: caller(running, HOST_OWNER) };
}

const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;

describe("an owner's work on a Host that serves several owners stays in its own folders", () => {
  it("refuses a task checkout outside them, over HTTP and MCP", async () => {
    const { running, asBob, rootA, rootB, hostRoot } = await host();
    const run = (checkout: unknown) =>
      asBob("POST", "/api/runs", { project_root: rootB, pipeline: "pipelines/bob-pipe.pipeline.yaml", task: { id: "t", goal: "g", checkout } });
    await symlink(rootA, path.join(rootB, "out"));
    for (const checkout of [rootA, hostRoot, "../alice", "out", { branch: "x" }]) {
      const refused = await run(checkout);
      expect(refused.status, `${JSON.stringify(checkout)} ${JSON.stringify(refused.body)}`).toBe(400);
      expect(JSON.stringify(refused.body)).toMatch(/[Cc]heckout/);
    }
    const overMcp = await mcpAs(running, BOB, "start_run", { project_root: rootB, pipeline: "pipelines/bob-pipe.pipeline.yaml", task_path: "tasks/bob-task.task.yaml", checkout: rootA });
    expect(overMcp.isError, JSON.stringify(overMcp.payload)).toBe(true);
    expect((await run(".")).status).toBeLessThan(300);
  });

  it("starts an inline stage in the owner's root, and refuses files and roots outside it", async () => {
    const { running, asBob, rootA, rootB, hostRoot } = await host();
    const started = await mcpAs(running, BOB, "start_run", { stage: STAGE_BODY, task: { id: "t", goal: "g" } });
    expect(started.isError, JSON.stringify(started.payload)).toBe(false);
    const run = await asBob("GET", `/api/runs/${started.payload.runId}`);
    expect(JSON.stringify(run.body)).not.toContain(hostRoot);
    for (const task_path of [path.join(rootA, "tasks", "alice-task.task.yaml"), path.join(hostRoot, "tasks", "host-task.task.yaml")]) {
      const refused = await mcpAs(running, BOB, "start_run", { stage: STAGE_BODY, task_path });
      expect(refused.isError, JSON.stringify(refused.payload)).toBe(true);
    }
    const elsewhere = await asBob("POST", "/api/runs", { project_root: hostRoot, pipeline: "pipelines/host-pipe.pipeline.yaml", task: "tasks/host-task.task.yaml" });
    expect(elsewhere.status).toBeGreaterThanOrEqual(400);
    expect(rootB).toContain("bob");
  });

  it("writes no agent or function through a linked folder, and reads no agent through it", async () => {
    const { asAlice, asBob, rootA, rootB } = await host();
    expect((await asAlice("POST", `/api/agents${at(rootA)}`, { definition: agentDefinition(ALICE, { id: "mine" }) })).status).toBe(201);
    await mkdir(path.join(rootA, "functions"));
    await symlink(path.join(rootA, "agents"), path.join(rootB, "agents"));
    await symlink(path.join(rootA, "functions"), path.join(rootB, "functions"));
    expect((await asBob("GET", `/api/agents${at(rootB)}`)).status).toBeGreaterThanOrEqual(400);
    expect((await asBob("POST", `/api/agents${at(rootB)}`, { definition: agentDefinition(BOB, { id: "added" }) })).status).toBeGreaterThanOrEqual(400);
    const fn = { id: "added", name: "added", kind: "verification", source: "export default async function execute() { return { passed: true }; }\n" };
    expect((await asBob("POST", `/api/functions${at(rootB)}`, { definition: fn })).status).toBeGreaterThanOrEqual(400);
    expect(await readdir(path.join(rootA, "agents"))).toEqual(["mine.agent.yaml"]);
    expect(await readdir(path.join(rootA, "functions"))).toEqual([]);
  });

  it("reads no draft through a link that leaves the root", async () => {
    const { running, asBob, rootA, rootB } = await host();
    await symlink(rootA, path.join(rootB, "link"));
    const file = "link/pipelines/alice-pipe.pipeline.yaml";
    for (const args of [{ path: file, project_root: rootB }, { path: "pipelines/bob-pipe.pipeline.yaml", project_root: rootB, task_path: "link/tasks/alice-task.task.yaml" }]) {
      expect(JSON.stringify(await mcpAs(running, BOB, "read_pipeline", args))).not.toContain("Secret prompt of alice");
      expect(JSON.stringify(await mcpAs(running, BOB, "read_pipeline", args))).not.toContain("Secret goal of alice");
    }
    expect(JSON.stringify((await asBob("POST", "/api/drafts/load", { path: file, project_root: rootB })).body)).not.toContain("Secret");
    expect(rootA).toContain("alice");
  });

  it("keeps a Workshop build and autosave to the owner of their project root", async () => {
    const { asAlice, asBob, asHost, rootA, rootB } = await host();
    const made = await asAlice("POST", "/api/workshop/focus", { projectRoot: rootA, relativePath: "pipelines/alice-pipe.pipeline.yaml" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.build.id as string;
    const draft = { pipeline: { id: "alice-pipe", stages: [STAGE_BODY] } };
    expect((await asAlice("GET", "/api/workshop/builds")).body.builds.map((b: { id: string }) => b.id)).toEqual([id]);
    expect((await asHost("GET", "/api/workshop/builds")).body.builds.map((b: { id: string }) => b.id)).toEqual([id]);
    expect((await asBob("GET", "/api/workshop/builds")).body.builds).toEqual([]);
    expect(JSON.stringify((await asBob("GET", "/api/workshop/picker")).body)).not.toContain(id);
    expect((await asBob("GET", `/api/workshop/builds/${id}`)).status).toBe(404);
    expect((await asBob("PUT", `/api/workshop/builds/${id}`, { draft })).status).toBe(404);
    expect((await asBob("POST", "/api/workshop/builds", { draft, projectRoot: rootA })).status).toBe(400);
    expect((await asBob("POST", "/api/workshop/builds", { draft, id, projectRoot: rootB })).status).toBeGreaterThanOrEqual(400);
    // With one root of its own, an owner's blank build is tied to it.
    expect((await asBob("POST", "/api/workshop/builds", { draft })).body.build.projectRoot).toBe(rootB);
    expect((await asAlice("GET", `/api/workshop/builds/${id}`)).body.build.projectRoot).toBe(rootA);

    const slot = { key: "shared", draft, messages: [], autoApply: false };
    expect((await asAlice("PUT", "/api/workshop/autosave", { ...slot, project_root: rootA })).status).toBe(200);
    expect((await asBob("GET", `/api/workshop/autosave?key=shared&project_root=${encodeURIComponent(rootB)}`)).body.autosave).toBeNull();
    expect((await asBob("PUT", "/api/workshop/autosave", { ...slot, project_root: rootB })).status).toBe(400);
    expect((await asBob("DELETE", "/api/workshop/autosave", { key: "shared", project_root: rootB })).status).toBe(400);
    expect((await asAlice("GET", `/api/workshop/autosave?key=shared&project_root=${encodeURIComponent(rootA)}`)).body.autosave).not.toBeNull();
  });

  it("lists a registration stored under another letter case as it was stored", async (context) => {
    const { running, asHost, base } = await host();
    const folder = path.join(base, "Mixed");
    await seed(folder, "mixed");
    const lower = path.join(base, "mixed");
    if (await readFile(path.join(lower, "stageflow.yaml")).then(() => false, () => true)) context.skip();
    await running.store.ensureProject(HOST_OWNER, lower);
    const listed = (await asHost("GET", "/api/health")).body.catalog_roots as Array<{ project_root: string }>;
    expect(listed.map((root) => root.project_root)).toContain(realpathSync(lower));
  });
});

describe("OwnerRoots at scale and with a failing Host callback", () => {
  const rowsIn = async (count: number) => {
    const base = await realpath(await scratch("sf-conf-many-"));
    const rows = [];
    for (let i = 0; i < count; i++) {
      const row = path.join(base, `o${i}`);
      await mkdir(row);
      rows.push({ owner: { id: `o${i}` }, row });
    }
    return { base, rows };
  };
  const storeOf = (rows: Array<{ owner: { id: string }; row: string }>) => ({
    listRegisteredProjectsAllOwners: async () => rows,
    ensureProject: async (owner: { id: string }, row: string) => (rows.push({ owner, row }), row),
    removeProject: async () => true,
  });

  it("resolves each registered folder once per read, however many are asked about", async () => {
    const { base, rows } = await rowsIn(200);
    const roots = new OwnerRoots({ hostOwner: HOST_OWNER, cwd: base + "-host", store: storeOf(rows), cacheMs: 60_000 });
    const native = realpathSync.native;
    const spy = vi.fn(native);
    realpathSync.native = spy as unknown as typeof native;
    try {
      expect(await roots.ownedRoots(async () => rows.map((r) => ({ owner: r.owner, projectRoot: r.row })))()).toHaveLength(200);
    } finally {
      realpathSync.native = native;
    }
    expect(spy.mock.calls.length).toBeLessThan(2 * rows.length);
  });

  it("is not stalled by a defaultProjectRoot that hangs or throws for one owner", async () => {
    const { base, rows } = await rowsIn(2);
    const roots = new OwnerRoots({
      hostOwner: HOST_OWNER,
      cwd: base + "-host",
      store: storeOf(rows),
      namedTimeoutMs: 100,
      defaultProjectRoot: (owner) => {
        if (owner.id === "o0") return new Promise<string>(() => {});
        if (owner.id === "o1") throw new Error("no such owner");
        return path.join(base, owner.id);
      },
    });
    const carol = { id: "carol" };
    await mkdir(path.join(base, "carol"));
    const started = Date.now();
    await expect(roots.register(carol, path.join(base, "carol"))).resolves.toBeDefined();
    expect(await roots.namedDefaultFor(rows[0]!.owner)).toBeUndefined();
    expect(await roots.namedDefaultFor(rows[1]!.owner)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
