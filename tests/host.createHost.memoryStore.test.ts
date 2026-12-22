import { access, cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { InMemoryMemoryStore } from "../src/memory/store.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  agentDefinition,
  caller,
  mcpAs,
  memoryStores,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

const exists = (file: string) => access(file).then(() => true, () => false);
const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;

/** A root holding the fixture catalog and a pipeline that attaches the memory `pool`. */
async function catalogRoot(prefix: string): Promise<string> {
  const root = await project(prefix);
  for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "pipelines", "pooled.pipeline.yaml"), "id: pooled\nmemories:\n  - pool\nstages:\n  - id: clarify\n    uses: ../stages/clarify.yaml\n");
  return root;
}

/** An embedded Host serving two owners on roots of their own, and the Host owner on the default root, with memories in an injected store. */
async function memoryStoreHost() {
  const memories = new InMemoryMemoryStore();
  const agents = new MemoryAgentStore();
  const hostRoot = await project("sf-mem-store-host-");
  const agent = stageKeyedAgent({ clarify: [{ type: "emit", envelope: okEnvelope("clarify") }, { type: "emit", envelope: okEnvelope("clarify") }] });
  const host = await startHost(hostRoot, agents, new MemoryTimerStore(), {
    resolveOwner,
    agent,
    stores: { ...memoryStores(await scratch("sf-mem-store-ws-"), agents, new MemoryTimerStore()), memories },
  });
  const rootA = await catalogRoot("sf-mem-store-a-");
  const rootB = await catalogRoot("sf-mem-store-b-");
  const asHost = caller(host, HOST_OWNER);
  const asAlice = caller(host, ALICE);
  const asBob = caller(host, BOB);
  expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
  expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
  return { host, memories, rootA, rootB, asHost, asAlice, asBob };
}

describe("an embedded Host started with an injected memory store (#285)", () => {
  it("keeps every owner's memories in the store, apart, and none on the Host's disk", async () => {
    const { host, memories, asHost, asAlice, asBob } = await withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, () => memoryStoreHost());
    expect((await asHost("POST", "/api/memories", { id: "pool", description: "host pool" })).status).toBe(201);
    expect((await asAlice("POST", "/api/memories", { id: "pool", description: "alice pool" })).status).toBe(201);
    expect((await asAlice("PATCH", "/api/memories/pool", { body: "alice cover" })).status).toBe(200);
    // Stages add cards; the console lists and reads them from the same store.
    await memories.putCard(ALICE, "pool", "lead", "alice card", "create");
    expect((await asAlice("GET", "/api/memories/pool/cards")).body).toMatchObject({ keys: ["lead"] });
    expect((await asBob("GET", "/api/memories/pool/cards")).status).toBe(404);

    expect(await memories.get(ALICE, "pool")).toEqual({ id: "pool", description: "alice pool" });
    expect(await memories.readCover(ALICE, "pool")).toEqual({ body: "alice cover", previous: "" });
    expect(await memories.get(HOST_OWNER, "pool")).toEqual({ id: "pool", description: "host pool" });
    expect(await memories.get(BOB, "pool")).toBeUndefined();

    const ids = async (call: typeof asAlice) => (await call("GET", "/api/memories")).body.memories.map((m: { id: string }) => m.id);
    expect(await ids(asAlice)).toEqual(["pool"]);
    expect(await ids(asBob)).toEqual([]);
    expect((await asBob("GET", "/api/memories/pool")).status).toBe(404);
    expect((await asBob("PATCH", "/api/memories/pool", { body: "overwritten" })).status).toBe(404);
    expect((await asHost("GET", "/api/memories/pool")).body.body).toBe("");
    expect((await asAlice("GET", "/api/memories/pool")).body.body).toBe("alice cover");

    // MCP reads the same store, for the caller's owner only.
    expect((await mcpAs(host, ALICE, "get_memory", { id: "pool" })).payload).toMatchObject({ id: "pool", body: "alice cover" });
    expect((await mcpAs(host, BOB, "get_memory", { id: "pool" })).isError).toBe(true);

    // Nothing was written under $STAGEFLOW_HOME/memories.
    const home = process.env.STAGEFLOW_HOME!;
    expect(await exists(path.join(home, "memories", "pool"))).toBe(false);
    expect(await exists(path.join(home, "memories", ".owners", ALICE.id))).toBe(false);
  });

  it("checks agents and pipelines against the store, for their own owner", async () => {
    const { rootA, rootB, asAlice, asBob } = await memoryStoreHost();
    expect((await asAlice("POST", "/api/memories", { id: "pool", description: "alice pool" })).status).toBe(201);

    // An agent may attach its own owner's memory from the store, and not another owner's.
    expect((await asAlice("POST", `/api/agents${at(rootA)}`, { definition: agentDefinition(ALICE, { memories: ["pool"] }) })).status).toBe(201);
    const bobAgent = await asBob("POST", `/api/agents${at(rootB)}`, { definition: agentDefinition(BOB, { memories: ["pool"] }) });
    expect(bobAgent.status).toBe(422);
    expect(bobAgent.body.issues).toEqual([expect.objectContaining({ code: "agent.memory_unavailable" })]);

    // Catalog validation finds Alice's memory, and not Bob's.
    const validate = (call: typeof asAlice, root: string) =>
      call("POST", "/api/catalog/validate", { project_root: root, pipeline: "pipelines/pooled.pipeline.yaml" });
    const alice = await validate(asAlice, rootA);
    expect(alice.status).toBe(200);
    expect(alice.body.findings.filter((f: { code: string }) => f.code === "pipeline.memory_unavailable")).toEqual([]);
    const bob = await validate(asBob, rootB);
    expect(bob.body.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "pipeline.memory_unavailable" })]));
  });

  it("runs a pipeline that attaches a memory from the store, for its owner only", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const { host, rootA, rootB, asAlice, asBob } = await memoryStoreHost();
      expect((await asAlice("POST", "/api/memories", { id: "pool", description: "alice pool" })).status).toBe(201);
      const start = (call: typeof asAlice, root: string) =>
        call("POST", "/api/runs", { project_root: root, pipeline: "pipelines/pooled.pipeline.yaml", task: "tasks/sample.task.yaml" });

      const started = await start(asAlice, rootA);
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = String(started.body.runId);
      await poll(async () => (await host.store.readRun(ALICE, runId)).status === "succeeded", "alice's run");

      const refused = await start(asBob, rootB);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(refused.body)).toContain("pipeline.memory_unavailable");
    });
  });

  it("keeps a plain local Host's memories in its folders", async () => {
    const root = await project("sf-mem-store-local-");
    await mkdir(path.join(root, "pipelines"), { recursive: true });
    const host = await startHost(root, new MemoryAgentStore(), new MemoryTimerStore());
    const call = caller(host);
    expect((await call("POST", "/api/memories", { id: "notes", description: "local" })).status).toBe(201);
    expect(await exists(path.join(process.env.STAGEFLOW_HOME!, "memories", "notes", "memory.yaml"))).toBe(true);
  });
});
