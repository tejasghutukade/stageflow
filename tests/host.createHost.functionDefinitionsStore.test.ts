import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, caller, memoryStores, project, resolveOwner, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";

afterEach(runCleanups);

const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
const listed = (dir: string) => readdir(dir).catch(() => [] as string[]);
const SOURCE = "export default async function execute() {\n  return { ok: true };\n}\n";
const lookup = (description: string) => ({
  id: "lookup",
  name: "lookup",
  kind: "tool",
  tool_name: "lookup",
  tool_description: description,
  input_schema: { type: "object", properties: {} },
  source: SOURCE,
});

/** Stores that outlive one Host, as an embedder's database would; each Host started on them is a fresh process. */
async function durableStores() {
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  return { agents, timers, stores: memoryStores(await scratch("sf-fn-defs-ws-"), agents, timers) };
}

async function functionsHost(state: Awaited<ReturnType<typeof durableStores>>, functionDefinitions?: "files" | "store") {
  return startHost(await project("sf-fn-defs-host-"), state.agents, state.timers, {
    resolveOwner,
    stores: state.stores,
    ...(functionDefinitions ? { functionDefinitions } : {}),
  });
}

describe("function definitions kept in the store (createHost({ functionDefinitions: 'store' }))", () => {
  it("writes a function's file back from the store when a Host starts on a fresh disk", async () => {
    const state = await durableStores();
    const root = await project("sf-fn-defs-a-");
    const first = await functionsHost(state, "store");
    const asAlice = caller(first, ALICE);
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", `/api/functions${at(root)}`, { definition: lookup("Looks something up.") })).status).toBe(201);
    await first.close();
    // The disk is replaced: the project root comes back empty.
    await rm(root, { recursive: true, force: true });
    await mkdir(path.join(root, "agents"), { recursive: true });

    const second = await functionsHost(state, "store");
    expect(await listed(path.join(root, "functions"))).toEqual(["lookup.function.js"]);
    const detail = await caller(second, ALICE)("GET", `/api/functions/lookup${at(root)}`);
    expect(detail.status).toBe(200);
    expect(detail.body.definition.tool_description).toBe("Looks something up.");
    // Readers of functions/ see it: an agent can attach it.
    const agent = await caller(second, ALICE)("POST", `/api/agents${at(root)}`, {
      definition: { id: "helper", name: "Helper", instructions: "Answer briefly.", model: { id: "faux-embedded/agent-model" }, tools: { functions: [{ id: "lookup" }] } },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
  });

  it("keeps the store's version over a hand edit, imports a file for a new id once, and removes a deleted function's file", async () => {
    const state = await durableStores();
    const host = await functionsHost(state, "store");
    const asAlice = caller(host, ALICE);
    const root = await project("sf-fn-defs-b-");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", `/api/functions${at(root)}`, { definition: lookup("Stored description.") })).status).toBe(201);
    const file = path.join(root, "functions", "lookup.function.js");
    const stored = await readFile(file, "utf8");
    await writeFile(file, stored.replace("Stored description.", "Edited on disk."));
    expect((await asAlice("GET", `/api/functions/lookup${at(root)}`)).body.definition.tool_description).toBe("Stored description.");
    expect(await readFile(file, "utf8")).toBe(stored);

    await writeFile(
      path.join(root, "functions", "added.function.yaml"),
      "id: added\nname: added\nkind: verification\nsource: |\n  export default async function execute() { return { passed: true }; }\n",
    );
    const ids = async () => ((await asAlice("GET", `/api/functions${at(root)}`)).body.functions as Array<{ id: string }>).map((fn) => fn.id).sort();
    expect(await ids()).toEqual(["added", "lookup"]);

    expect((await asAlice("DELETE", `/api/functions/added${at(root)}`)).status).toBe(200);
    expect(await listed(path.join(root, "functions"))).toEqual(["lookup.function.js"]);
    expect(await ids()).toEqual(["lookup"]);
  });

  it("keeps files as the truth by default", async () => {
    const state = await durableStores();
    const host = await functionsHost(state);
    const asAlice = caller(host, ALICE);
    const root = await project("sf-fn-defs-files-");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", `/api/functions${at(root)}`, { definition: lookup("On disk.") })).status).toBe(201);
    await rm(path.join(root, "functions", "lookup.function.js"));
    expect((await asAlice("GET", `/api/functions${at(root)}`)).body.functions).toEqual([]);
  });
});
