import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryCatalogDefinitionStore } from "../src/catalog/memoryDefinitionStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, BOB, caller, memoryStores, project, resolveOwner, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";

afterEach(runCleanups);

const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
const MODEL = "faux-embedded/agent-model";
const IO = "io:\n  input:\n    schema:\n      type: object\n  output:\n    schema:\n      type: object\n";

async function durableStores() {
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  const catalog = new MemoryCatalogDefinitionStore();
  return { agents, timers, catalog, stores: { ...memoryStores(await scratch("sf-cat-defs-ws-"), agents, timers), catalog } };
}

async function catalogHost(
  state: Awaited<ReturnType<typeof durableStores>>,
  options: { pipelineDefinitions?: "files" | "store"; taskDefinitions?: "files" | "store" } = {},
) {
  return startHost(await project("sf-cat-defs-host-"), state.agents, state.timers, {
    resolveOwner,
    stores: state.stores,
    ...options,
  });
}

function stageYaml(prompt: string): string {
  return `id: s\nsystem_prompt: ${prompt}\nmodel: ${MODEL}\n${IO}`;
}

async function seedProject(root: string, pipelineId = "hello", prompt = "Say hello."): Promise<void> {
  await mkdir(path.join(root, "pipelines"), { recursive: true });
  await mkdir(path.join(root, "tasks"), { recursive: true });
  await writeFile(
    path.join(root, "stageflow.yaml"),
    `version: 1\nmodel: ${MODEL}\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n`,
  );
  await writeFile(
    path.join(root, "pipelines", `${pipelineId}.pipeline.yaml`),
    `id: ${pipelineId}\nstages:\n  - id: s\n    uses: s.yaml\n`,
  );
  await writeFile(path.join(root, "pipelines", "s.yaml"), stageYaml(prompt));
  await writeFile(path.join(root, "tasks", "work.task.yaml"), "id: work\ngoal: Do the work.\n");
}

describe("pipeline and task definitions kept in the store", () => {
  it("lists pipelines and tasks after a Host starts on a fresh disk", async () => {
    const state = await durableStores();
    const root = await project("sf-cat-defs-a-");
    await seedProject(root);
    const first = await catalogHost(state, { pipelineDefinitions: "store", taskDefinitions: "store" });
    const asAlice = caller(first, ALICE);
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("GET", `/api/pipelines${at(root)}`)).body.pipelines.map((pipeline: { id: string }) => pipeline.id)).toEqual(["hello"]);
    expect((await asAlice("GET", `/api/tasks${at(root)}`)).body.tasks.map((task: { id: string }) => task.id)).toEqual(["work"]);
    await first.close();
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });

    const second = await catalogHost(state, { pipelineDefinitions: "store", taskDefinitions: "store" });
    const listedPipelines = await caller(second, ALICE)("GET", `/api/pipelines${at(root)}`);
    expect(listedPipelines.status).toBe(200);
    expect(listedPipelines.body.pipelines.map((pipeline: { id: string }) => pipeline.id)).toEqual(["hello"]);
    const listedTasks = await caller(second, ALICE)("GET", `/api/tasks${at(root)}`);
    expect(listedTasks.status).toBe(200);
    expect(listedTasks.body.tasks.map((task: { id: string }) => task.id)).toEqual(["work"]);
  });

  it("keeps the store's pipeline over a hand edit, and imports a new file once", async () => {
    const state = await durableStores();
    const host = await catalogHost(state, { pipelineDefinitions: "store", taskDefinitions: "store" });
    const asAlice = caller(host, ALICE);
    const root = await project("sf-cat-defs-b-");
    await seedProject(root, "hello", "Stored prompt.");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    await writeFile(path.join(root, "pipelines", "s.yaml"), stageYaml("Edited on disk."));
    const listed = await asAlice("GET", `/api/pipelines${at(root)}`);
    expect(listed.body.pipelines.map((pipeline: { id: string }) => pipeline.id)).toEqual(["hello"]);
    const detail = await asAlice("GET", `/api/catalog/file?path=${encodeURIComponent("pipelines/s.yaml")}&project_root=${encodeURIComponent(root)}`);
    expect(detail.status).toBe(200);
    expect(detail.body.content).toContain("Stored prompt.");
    expect(detail.body.content).not.toContain("Edited on disk.");

    await writeFile(
      path.join(root, "pipelines", "added.pipeline.yaml"),
      "id: added\nstages:\n  - id: s\n    uses: s.yaml\n",
    );
    const ids = ((await asAlice("GET", `/api/pipelines${at(root)}`)).body.pipelines as Array<{ id: string }>).map((pipeline) => pipeline.id).sort();
    expect(ids).toEqual(["added", "hello"]);
  });

  it("keeps each owner's pipelines apart", async () => {
    const state = await durableStores();
    const host = await catalogHost(state, { pipelineDefinitions: "store", taskDefinitions: "store" });
    const aliceRoot = await project("sf-cat-defs-alice-");
    const bobRoot = await project("sf-cat-defs-bob-");
    await seedProject(aliceRoot, "alice-pipe", "Alice.");
    await mkdir(path.join(bobRoot, "pipelines"), { recursive: true });
    await mkdir(path.join(bobRoot, "tasks"), { recursive: true });
    await writeFile(
      path.join(bobRoot, "stageflow.yaml"),
      `version: 1\nmodel: ${MODEL}\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n`,
    );
    expect((await caller(host, ALICE)("POST", "/api/projects", { project_root: aliceRoot })).status).toBe(200);
    expect((await caller(host, BOB)("POST", "/api/projects", { project_root: bobRoot })).status).toBe(200);
    expect((await caller(host, ALICE)("GET", `/api/pipelines${at(aliceRoot)}`)).body.pipelines.map((pipeline: { id: string }) => pipeline.id)).toEqual(["alice-pipe"]);
    const bobList = await caller(host, BOB)("GET", `/api/pipelines${at(bobRoot)}`);
    expect(bobList.body.pipelines).toEqual([]);
    const aliceOnBob = await caller(host, ALICE)("GET", `/api/pipelines${at(bobRoot)}`);
    expect(aliceOnBob.status).toBe(400);
  });

  it("keeps files as the truth by default", async () => {
    const state = await durableStores();
    const host = await catalogHost(state);
    const asAlice = caller(host, ALICE);
    const root = await project("sf-cat-defs-files-");
    await seedProject(root);
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("GET", `/api/pipelines${at(root)}`)).body.pipelines.map((pipeline: { id: string }) => pipeline.id)).toEqual(["hello"]);
    await rm(path.join(root, "pipelines", "hello.pipeline.yaml"));
    expect((await asAlice("GET", `/api/pipelines${at(root)}`)).body.pipelines).toEqual([]);
  });
});

describe("store-backed definitions never lose files", () => {
  const BOTH = { pipelineDefinitions: "store", taskDefinitions: "store" } as const;
  const CI = ".github/workflows/ci.yml";

  async function registered(prefix: string) {
    const state = await durableStores();
    const host = await catalogHost(state, BOTH);
    const asAlice = caller(host, ALICE);
    const root = await project(prefix);
    await seedProject(root);
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    return { state, host, asAlice, root };
  }

  const list = (asAlice: ReturnType<typeof caller>, root: string) => asAlice("GET", `/api/pipelines${at(root)}`);

  it("leaves other YAML alone", async () => {
    const { asAlice, root } = await registered("sf-cat-defs-other-");
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    await writeFile(path.join(root, CI), "on: push\n");
    await writeFile(path.join(root, "docker-compose.yml"), "services: {}\n");
    await list(asAlice, root);
    await writeFile(path.join(root, CI), "on: pull_request\n");
    await list(asAlice, root);
    expect(await readFile(path.join(root, CI), "utf8")).toBe("on: pull_request\n");
  });

  it("stores a REST write and keeps it across a fresh disk", async () => {
    const { state, host, asAlice, root } = await registered("sf-cat-defs-write-");
    const written = await asAlice("PUT", "/api/catalog/file", {
      project_root: root,
      path: "pipelines/s.yaml",
      content: stageYaml("Written by the console."),
    });
    expect(written.status).toBe(200);
    await list(asAlice, root);
    expect(await readFile(path.join(root, "pipelines", "s.yaml"), "utf8")).toContain("Written by the console.");
    await host.close();
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await catalogHost(state, BOTH);
    expect(await readFile(path.join(root, "pipelines", "s.yaml"), "utf8")).toContain("Written by the console.");
  });

  it("keeps a manifest edit made on a disk that has the pipelines", async () => {
    const { asAlice, root } = await registered("sf-cat-defs-manifest-");
    await list(asAlice, root);
    const manifest = path.join(root, "stageflow.yaml");
    const edited = `${await readFile(manifest, "utf8")}# edited by settings\n`;
    await writeFile(manifest, edited);
    await list(asAlice, root);
    expect(await readFile(manifest, "utf8")).toBe(edited);
  });

  it("does not write through a symbolic link", async () => {
    const { asAlice, root } = await registered("sf-cat-defs-link-");
    await list(asAlice, root);
    const outside = await scratch("sf-cat-defs-outside-");
    await writeFile(path.join(outside, "s.yaml"), "outside\n");
    await rm(path.join(root, "pipelines"), { recursive: true });
    await symlink(outside, path.join(root, "pipelines"));
    await list(asAlice, root);
    expect(await readFile(path.join(outside, "s.yaml"), "utf8")).toBe("outside\n");
  });
});
