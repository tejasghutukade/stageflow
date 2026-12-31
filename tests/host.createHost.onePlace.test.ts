import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import type { CreateHostOptions } from "../src/host/index.js";
import { withEnv } from "./helpers/withEnv.js";
import { ALICE, caller, mcpAs, project, resolveOwner, runCleanups, startHost } from "./helpers/multiOwnerHost.js";

afterEach(runCleanups);

const blobs = new MemoryBlobStore();
const model = "faux-embedded/agent-model";

/** A Host serving an owner whose only place is the root the Host names for it, as one run as a service would. */
async function onePlace(options: Partial<CreateHostOptions> = { fileChoice: false }) {
  const rootDir = await project("sf-one-place-host-");
  const own = await project("sf-one-place-own-");
  const host = await startHost(rootDir, new MemoryAgentStore(), new MemoryTimerStore(), {
    blobs,
    resolveOwner,
    defaultProjectRoot: (owner) => (owner.id === ALICE.id ? own : undefined),
    ...options,
  });
  return { host, own, call: caller(host, ALICE), mcp: (name: string, args: Record<string, unknown>) => mcpAs(host, ALICE, name, args) };
}

const read = (root: string, file: string) => readFile(path.join(root, file), "utf8");

function expectNameInUse(response: { status: number; body: Record<string, any> }, kind: string, name: string): void {
  expect(response.status).toBe(409);
  expect(response.body.error?.message ?? response.body.message ?? response.body.error).toBe(`${kind} name "${name}" is already in use`);
}

const draft = (id: string) => ({
  pipeline: { id, model: "faux-embedded/agent-model", stages: [{ id: "work", uses: "./work.yaml" }] },
  stages: [{ path: "work.yaml", body: { id: "work", system_prompt: `Do ${id}.`, io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } } } }],
});

describe("createHost({ fileChoice })", () => {
  it("reports file_choice with the other capabilities, offered by default", async () => {
    const off = await onePlace();
    const on = await onePlace({});
    const find = (body: Record<string, any>) => body.capabilities.find((c: { id: string }) => c.id === "file_choice");
    expect(find((await off.call("GET", "/api/host-info")).body)).toEqual({ id: "file_choice", available: false, reason: "disabled_by_host" });
    expect(find((await on.call("GET", "/api/capabilities")).body)).toEqual({ id: "file_choice", available: true });
  });

  it("still needs a folder from a caller of a Host that offers the choice", async () => {
    const { call } = await onePlace({});
    const task = await call("POST", "/api/tasks", { id: "demo", goal: "Do it" });
    expect(task.status).toBe(400);
    expect(task.body.error).toBe("directory is required");
  });

  it("creates tasks, stages and pipelines over HTTP with no project or folder, and refuses a taken name", async () => {
    const { call, own } = await onePlace();

    expect((await call("POST", "/api/tasks", { id: "demo", goal: "First" })).status).toBe(201);
    expectNameInUse(await call("POST", "/api/tasks", { id: "demo", goal: "Second" }), "Task", "demo");
    expect(await read(own, "tasks/demo.task.yaml")).toContain("First");

    expect((await call("POST", "/api/stages", { id: "review", system_prompt: "First", model })).status).toBe(201);
    expectNameInUse(await call("POST", "/api/stages", { id: "review", system_prompt: "Second", model }), "Stage", "review");

    expect((await call("POST", "/api/pipelines", { id: "review", stages: [{ id: "review" }] })).status).toBe(201);
    expectNameInUse(await call("POST", "/api/pipelines", { id: "review", stages: [{ id: "review" }] }), "Pipeline", "review");
    expect(await read(own, "review.yaml")).toContain("First");

    const tasks = await call("GET", "/api/tasks");
    expect(tasks.body.tasks.map((t: { id: string }) => t.id)).toEqual(["demo"]);
  });

  it.each([
    ["sf init", "  pipelines: [pipelines, workshop]\n  tasks: [tasks, workshop]\n"],
    ["pipelines-only", "  pipelines: [pipelines]\n  tasks: [tasks]\n"],
  ])("lists the pipeline it just saved in a project with a %s manifest", async (_name, catalog) => {
    const { call, own } = await onePlace();
    await writeFile(path.join(own, "stageflow.yaml"), `version: 1\ncatalog:\n${catalog}`);
    expect((await call("POST", "/api/stages", { id: "review", system_prompt: "Look.", model })).status).toBe(201);
    const made = await call("POST", "/api/pipelines", { id: "rev", stages: [{ id: "review" }] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const listed = await call("GET", "/api/pipelines");
    expect(listed.body.pipelines.map((p: { id: string }) => p.id)).toContain("rev");
  });

  it("refuses a pipeline name that a saved pipeline in another folder has", async () => {
    const { call, own } = await onePlace();
    await call("POST", "/api/tasks", { id: "seed", goal: "Registers the root" });
    expect((await call("POST", "/api/drafts/create", { draft: draft("flow") })).status).toBe(201);
    await call("POST", "/api/stages", { id: "review", system_prompt: "Look.", model });
    expectNameInUse(await call("POST", "/api/pipelines", { id: "flow", stages: [{ id: "review" }] }), "Pipeline", "flow");
    await expect(read(own, "flow.pipeline.yaml")).rejects.toThrow();
  });

  it("never writes a stage over a file that holds something else", async () => {
    const { call, own } = await onePlace();
    await call("GET", "/api/tasks");
    await call("POST", "/api/tasks", { id: "seed", goal: "Registers the root" });
    await writeFile(path.join(own, "notes.yaml"), "keep: me\n");
    expect((await call("POST", "/api/stages", { id: "notes", system_prompt: "New" })).status).toBe(201);
    expect(await read(own, "notes.yaml")).toBe("keep: me\n");
    expect(await read(own, "notes-2.yaml")).toContain("New");
  });

  it("saves, plans and saves again a draft package in a folder it picks", async () => {
    const { call, own } = await onePlace();
    await call("POST", "/api/tasks", { id: "seed", goal: "Registers the root" });
    await mkdir(path.join(own, "workshop", "flow"), { recursive: true });
    await writeFile(path.join(own, "workshop", "flow", "work.yaml"), "keep: me\n");

    const plan = await call("POST", "/api/drafts/plan", { mode: "create", draft: draft("flow") });
    expect(plan.status).toBe(200);
    expect(plan.body.directory).toBe("workshop/flow-2");
    const created = await call("POST", "/api/drafts/create", { draft: draft("flow") });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(await read(own, "workshop/flow/work.yaml")).toBe("keep: me\n");

    expectNameInUse(await call("POST", "/api/drafts/create", { draft: draft("flow") }), "Pipeline", "flow");

    const next = draft("flow");
    next.stages[0]!.body.system_prompt = "Changed.";
    const saved = await call("POST", "/api/drafts/overwrite", { draft: next });
    expect(saved.status).toBe(200);
    expect(await read(own, "workshop/flow-2/work.yaml")).toContain("Changed.");
  });

  it("creates a trigger with no folder", async () => {
    const { call, own } = await onePlace();
    await call("POST", "/api/drafts/create", { draft: draft("flow") });
    const body = { id: "go", pipeline: "flow", kind: "manual" };
    const made = await call("POST", "/api/triggers", body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(await read(own, "triggers/go.trigger.yaml")).toContain("flow");
    expectNameInUse(await call("POST", "/api/triggers", body), "Trigger", "go");
  });

  it("lets MCP tools write with no project, folder or file name", () => withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, async () => {
    const { mcp, own } = await onePlace();

    const task = await mcp("write_task", { mode: "create", id: "demo", goal: "Do it" });
    expect(task.isError, JSON.stringify(task.payload)).toBe(false);
    const stage = await mcp("write_stage", { mode: "create", id: "review", system_prompt: "Look." });
    expect(stage.isError, JSON.stringify(stage.payload)).toBe(false);
    const stages = [{ id: "work", system_prompt: "Work." }];
    const pipeline = await mcp("write_pipeline", { mode: "create", id: "flow", stages, allow_invalid: true });
    expect(pipeline.isError, JSON.stringify(pipeline.payload)).toBe(false);
    expect(await read(own, "workshop/flow/flow.pipeline.yaml")).toContain("flow");

    const again = await mcp("write_pipeline", { mode: "create", id: "flow", stages, allow_invalid: true });
    expect(again.isError).toBe(true);
    expect(again.payload.error).toBe('Pipeline name "flow" is already in use');
  }));

  it("creates agents, functions and datasets with no project, and refuses a taken name", () => withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, async () => {
    const { call, mcp } = await onePlace();

    const agent = { definition: { id: "helper", name: "Helper", instructions: "Answer briefly.", model: { id: model } } };
    expect((await call("POST", "/api/agents", agent)).status).toBe(201);
    expectNameInUse(await call("POST", "/api/agents", agent), "Agent", "helper");

    const fn = { definition: { id: "score", name: "Score", kind: "verification", source: "export default function execute() { return { passed: true, message: 'ok' }; }\n" } };
    expect((await call("POST", "/api/functions", fn)).status).toBe(201);
    expectNameInUse(await call("POST", "/api/functions", fn), "Function", "score");

    const dataset = { mode: "create", name: "cases", cases: [{ input: { text: "a" } }] };
    const made = await mcp("save_dataset", dataset);
    expect(made.isError, JSON.stringify(made.payload)).toBe(false);
    const again = await mcp("save_dataset", dataset);
    expect(JSON.stringify(again.payload)).toContain('Dataset name \\"cases\\" is already in use');
  }));
});
