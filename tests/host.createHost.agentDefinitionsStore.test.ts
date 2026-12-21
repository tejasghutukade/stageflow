import { access, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { agentProjectKey } from "../src/agents/store.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  agentDefinition,
  ALICE,
  caller,
  memoryStores,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

afterEach(runCleanups);

const exists = (file: string) => access(file).then(() => true, () => false);
const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
const SOURCE = "export default async function execute() {\n  return { ok: true };\n}\n";

/** Stores that outlive one Host, as an embedder's database would; each Host started on them is a fresh process. */
async function durableStores() {
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  return { agents, timers, stores: memoryStores(await scratch("sf-defs-ws-"), agents, timers) };
}

async function storeHost(state: Awaited<ReturnType<typeof durableStores>>, agentDefinitions?: "files" | "store") {
  return startHost(await project("sf-defs-host-"), state.agents, state.timers, {
    resolveOwner,
    stores: state.stores,
    ...(agentDefinitions ? { agentDefinitions } : {}),
  });
}

describe("agent definitions kept in the store (createHost({ agentDefinitions: 'store' }))", () => {
  it("creates, saves, enables and archives an agent without writing a file", async () => {
    const state = await durableStores();
    const host = await storeHost(state, "store");
    const asAlice = caller(host, ALICE);
    const root = await project("sf-defs-a-");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    const created = await asAlice("POST", `/api/agents${at(root)}`, { definition: agentDefinition(ALICE) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const saved = await asAlice("POST", `/api/agents/helper/save${at(root)}`, {
      baseRevision: created.body.agent.revision,
      definition: { ...created.body.definition, instructions: "Answer at length." },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await asAlice("POST", `/api/agents/helper/enable${at(root)}`)).status).toBe(200);
    expect(await readdir(path.join(root, "agents"))).toEqual([]);
    const detail = await asAlice("GET", `/api/agents/helper${at(root)}`);
    expect(detail.body.definition.instructions).toBe("Answer at length.");
    expect(detail.body.definition.enabled).toBe(true);
    expect((await asAlice("POST", `/api/agents/helper/archive${at(root)}`)).status).toBe(200);
    expect((await asAlice("GET", `/api/agents${at(root)}`)).body.agents).toEqual([]);
  });

  it("keeps every agent when a Host starts again on a fresh disk", async () => {
    const state = await durableStores();
    const root = await project("sf-defs-fresh-");
    const first = await storeHost(state, "store");
    const asAlice = caller(first, ALICE);
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", `/api/agents${at(root)}`, { definition: agentDefinition(ALICE) })).status).toBe(201);
    expect((await asAlice("POST", `/api/agents/helper/enable${at(root)}`)).status).toBe(200);
    await first.close();
    // The disk is replaced: the project root comes back empty.
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });

    const second = await storeHost(state, "store");
    const listed = await caller(second, ALICE)("GET", `/api/agents${at(root)}`);
    expect(listed.status).toBe(200);
    expect(listed.body.agents.map((agent: { id: string; enabled: boolean }) => [agent.id, agent.enabled])).toEqual([["helper", true]]);
    const row = await state.agents.getDefinition(ALICE, agentProjectKey(root), "helper");
    expect(row?.archived).toBe(false);
  });

  it("imports a file only for an agent the store has never had, and then ignores it", async () => {
    const state = await durableStores();
    const host = await storeHost(state, "store");
    const asAlice = caller(host, ALICE);
    const root = await project("sf-defs-import-");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    const file = path.join(root, "agents", "imported.agent.yaml");
    await writeFile(file, "id: imported\nname: Imported\ninstructions: From a file.\n");
    expect((await asAlice("GET", `/api/agents/imported${at(root)}`)).body.definition.instructions).toBe("From a file.");
    // Once the store has it, the file no longer changes it, and removing the file archives nothing.
    await writeFile(file, "id: imported\nname: Imported\ninstructions: Edited on disk.\n");
    expect((await asAlice("GET", `/api/agents/imported${at(root)}`)).body.definition.instructions).toBe("From a file.");
    await rm(file);
    expect((await asAlice("GET", `/api/agents${at(root)}`)).body.agents.map((agent: { id: string }) => agent.id)).toEqual(["imported"]);
  });

  it("keeps a function an agent's stored definition attaches from being deleted", async () => {
    const state = await durableStores();
    const host = await storeHost(state, "store");
    const asAlice = caller(host, ALICE);
    const root = await project("sf-defs-fn-");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    const fn = await asAlice("POST", `/api/functions${at(root)}`, {
      definition: { id: "lookup", name: "lookup", kind: "tool", tool_name: "lookup", tool_description: "Looks something up.", input_schema: { type: "object", properties: {} }, source: SOURCE },
    });
    expect(fn.status, JSON.stringify(fn.body)).toBe(201);
    const created = await asAlice("POST", `/api/agents${at(root)}`, {
      definition: agentDefinition(ALICE, { tools: { functions: [{ id: "lookup" }] } }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(await exists(path.join(root, "agents", "helper.agent.yaml"))).toBe(false);
    const refused = await asAlice("DELETE", `/api/functions/lookup${at(root)}`);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("agents/helper.agent.yaml");
  });

  it("keeps files as the truth by default", async () => {
    const state = await durableStores();
    const host = await storeHost(state);
    const asAlice = caller(host, ALICE);
    const root = await project("sf-defs-files-");
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", `/api/agents${at(root)}`, { definition: agentDefinition(ALICE) })).status).toBe(201);
    expect(await exists(path.join(root, "agents", "helper.agent.yaml"))).toBe(true);
    await rm(path.join(root, "agents", "helper.agent.yaml"));
    expect((await asAlice("GET", `/api/agents${at(root)}`)).body.agents).toEqual([]);
  });
});
