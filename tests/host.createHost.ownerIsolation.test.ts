import { access, cp, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { agentProjectKey } from "../src/agents/store.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  MODEL,
  PROVIDER,
  agentDefinition,
  caller,
  mcpAs,
  onCleanup,
  ownerAgent,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
  visitor,
} from "./helpers/multiOwnerHost.js";
import { withEnv } from "./helpers/withEnv.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";

afterEach(runCleanups);

const exists = (file: string) => access(file).then(() => true, () => false);

const FUNCTION_SOURCE = "export default async function execute() {\n  return { passed: true };\n}\n";
const functionDefinition = (id: string) => ({ id, name: id, kind: "verification", source: FUNCTION_SOURCE });

/** An embedded Host with two owners on roots of their own, and the Host owner on the default root. */
async function multiOwnerHost(options: Parameters<typeof startHost>[3] = {}) {
  const agents = new MemoryAgentStore();
  const hostRoot = await project("sf-iso-host-");
  const host = await startHost(hostRoot, agents, new MemoryTimerStore(), { resolveOwner, ...options });
  const rootA = await project("sf-iso-a-");
  const rootB = await project("sf-iso-b-");
  const asHost = caller(host, HOST_OWNER);
  const asAlice = caller(host, ALICE);
  const asBob = caller(host, BOB);
  expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
  expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
  return { host, agents, hostRoot, rootA, rootB, asHost, asAlice, asBob };
}

const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;

describe("project roots belong to the owner that registered them", () => {
  it("never names another owner's project when a run's task is only there", async () => {
    const { rootA, rootB, asAlice } = await multiOwnerHost();
    await writeFile(path.join(rootA, "only.pipeline.yaml"), "id: only\nstages:\n  - id: write\n    system_prompt: Write.\n");
    await writeFile(path.join(rootB, "theirs.task.yaml"), "id: theirs\ngoal: Theirs\n");
    const res = await asAlice("POST", "/api/runs", { task: "theirs.task.yaml", pipeline: "only.pipeline.yaml", project_root: rootA });
    expect(res.body.code, JSON.stringify(res.body)).toBe("task_not_found");
    expect(JSON.stringify(res.body)).not.toContain(path.basename(rootB));
  });

  it("keeps the default agent root to the Host owner: other owners can neither read, write nor archive it", async () => {
    const { agents, hostRoot, asHost, asAlice, asBob } = await multiOwnerHost();
    // The Host owner keeps the default root: no project_root needed.
    expect((await asHost("POST", "/api/agents", { definition: agentDefinition(HOST_OWNER) })).status).toBe(201);
    const file = path.join(hostRoot, "agents", "helper.agent.yaml");
    expect(await exists(file)).toBe(true);

    // Another owner with no project_root gets a clear error, never the Host owner's agents.
    for (const call of [asAlice, asBob]) {
      const listed = await call("GET", "/api/agents");
      expect(listed.status).toBe(400);
      expect(listed.body.code).toBe("project_root_required");
      expect(JSON.stringify(listed.body)).not.toContain("Helper of host");
      const created = await call("POST", "/api/agents", { definition: agentDefinition(ALICE) });
      expect(created.status).toBe(400);
      expect(created.body.code).toBe("project_root_required");
      expect((await call("GET", "/api/agents/helper")).status).toBe(400);
      expect((await call("POST", "/api/agents/helper/archive")).status).toBe(400);
    }
    // Naming the default root, or the workspace catalog, is refused too.
    expect((await asBob("GET", `/api/agents${at(hostRoot)}`)).status).toBe(400);
    expect((await asBob("POST", `/api/agents/helper/archive${at(hostRoot)}`)).status).toBe(400);
    const workspace = await asBob("GET", `/api/agents${at("workspace")}`);
    expect(workspace.status).toBe(400);
    expect(workspace.body.code).toBe("project_root_not_owned");

    // Nothing was imported into another owner's store, and the Host owner's file and agent are intact.
    expect(await agents.listDefinitions(ALICE, agentProjectKey(hostRoot))).toEqual([]);
    expect(await agents.listDefinitions(BOB, agentProjectKey(hostRoot))).toEqual([]);
    expect(await exists(file)).toBe(true);
    const mine = await asHost("GET", "/api/agents");
    expect(mine.status).toBe(200);
    expect(mine.body.agents.map((agent: { id: string }) => agent.id)).toEqual(["helper"]);
  });

  it("serves each owner's agents from its own root and never another owner's", async () => {
    const { agents, rootA, rootB, asAlice, asBob } = await multiOwnerHost();
    expect((await asAlice("POST", `/api/agents${at(rootA)}`, { definition: agentDefinition(ALICE) })).status).toBe(201);
    expect((await asBob("POST", `/api/agents${at(rootB)}`, { definition: agentDefinition(BOB) })).status).toBe(201);

    const aliceList = await asAlice("GET", `/api/agents${at(rootA)}`);
    expect(aliceList.body.agents.map((agent: { name: string }) => agent.name)).toEqual(["Helper of alice"]);
    expect((await asAlice("GET", `/api/agents/helper${at(rootA)}`)).body.definition.instructions).toBe("Answer briefly.");

    // Bob names Alice's root: it is not one of his roots, so it is refused before any file is read.
    for (const [method, route] of [
      ["GET", `/api/agents${at(rootA)}`],
      ["GET", `/api/agents/helper${at(rootA)}`],
      ["POST", `/api/agents/helper/archive${at(rootA)}`],
      ["POST", `/api/agents/helper/disable${at(rootA)}`],
    ] as const) {
      const refused = await asBob(method, route);
      expect(refused.status, `${method} ${route}`).toBe(400);
      expect(JSON.stringify(refused.body)).not.toContain("Helper of alice");
    }
    expect(await exists(path.join(rootA, "agents", "helper.agent.yaml"))).toBe(true);
    expect(await agents.listDefinitions(BOB, agentProjectKey(rootA))).toEqual([]);
    expect((await asAlice("GET", `/api/agents${at(rootA)}`)).body.agents).toHaveLength(1);

    // Each owner archives its own agent.
    expect((await asBob("POST", `/api/agents/helper/archive${at(rootB)}`)).status).toBe(200);
    expect(await exists(path.join(rootB, "agents", "helper.agent.yaml"))).toBe(false);
    expect(await exists(path.join(rootA, "agents", "helper.agent.yaml"))).toBe(true);
  });

  it("shares a catalog the Host owner registers after another owner, and keeps its files to nobody", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const catalog = await realpath(await scratch("sf-iso-catalog-"));
      for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
      await mkdir(path.join(catalog, "agents"));
      await mkdir(path.join(catalog, "functions"));
      await writeFile(path.join(catalog, "agents", "shared.agent.yaml"), "id: shared\nname: Shared\ninstructions: Catalog instructions.\n");
      await writeFile(path.join(catalog, "functions", "gate.function.yaml"), "id: gate\nname: gate\nkind: verification\nsource: |\n  export default async function execute() { return { passed: true }; }\n");
      const agent = stageKeyedAgent({ clarify: [{ type: "emit", envelope: okEnvelope("clarify") }, { type: "emit", envelope: okEnvelope("clarify") }] });
      const { host, agents, asHost, asAlice, asBob } = await multiOwnerHost({ agent });
      // The Host owner registers a folder another owner has: both run from it.
      expect((await asAlice("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
      expect((await asHost("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
      expect((await asBob("POST", "/api/projects", { project_root: catalog })).body.code).toBe("project_root_overlaps");

      const start = async (call: typeof asAlice) => {
        const started = await call("POST", "/api/runs", { project_root: catalog, pipeline: "pipelines/single.pipeline.yaml", task: "tasks/sample.task.yaml" });
        expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
        return String(started.body.runId);
      };
      const aliceRun = await start(asAlice);
      const hostRun = await start(asHost);
      for (const [owner, id] of [[ALICE, aliceRun], [HOST_OWNER, hostRun]] as const) {
        await poll(async () => (await host.store.readRun(owner, id)).status === "succeeded", `${owner.id}'s run`);
      }
      await expect(host.store.readRunMeta(ALICE, hostRun)).rejects.toThrow(/Run not found/);
      await expect(host.store.readRunMeta(HOST_OWNER, aliceRun)).rejects.toThrow(/Run not found/);
      expect(((await asAlice("GET", "/api/runs")).body.runs as Array<{ run_id: string }>).map((r) => r.run_id)).toEqual([aliceRun]);

      // The shared catalog is nobody's agent, function or channel root: reads and writes are refused for both.
      for (const call of [asAlice, asHost]) {
        for (const [method, route, body] of [
          ["GET", `/api/agents${at(catalog)}`, undefined],
          ["POST", `/api/agents${at(catalog)}`, { definition: agentDefinition(ALICE) }],
          ["POST", `/api/agents/shared/archive${at(catalog)}`, undefined],
          ["GET", `/api/functions${at(catalog)}`, undefined],
          ["POST", `/api/functions${at(catalog)}`, { definition: functionDefinition("mine") }],
          ["POST", "/api/channels", { target: "agent:shared", channel: "stable", project_root: catalog }],
        ] as const) {
          const refused = await call(method, route, body);
          expect(refused.status, `${method} ${route}`).toBe(400);
          expect(refused.body.code).toBe("project_root_not_owned");
        }
      }
      expect(await exists(path.join(catalog, "agents", "shared.agent.yaml"))).toBe(true);
      expect(await readdir(path.join(catalog, "functions"))).toEqual(["gate.function.yaml"]);
      for (const owner of [ALICE, BOB, HOST_OWNER]) expect(await agents.listDefinitions(owner, agentProjectKey(catalog))).toEqual([]);
    });
  });

  it("keeps a root one owner registered to that owner, and makes it a shared catalog once the Host owner registers it", async () => {
    const { rootA, asHost, asAlice, asBob } = await multiOwnerHost();
    expect((await asAlice("POST", `/api/agents${at(rootA)}`, { definition: agentDefinition(ALICE) })).status).toBe(201);
    expect((await asBob("GET", `/api/agents${at(rootA)}`)).status).toBe(400);
    expect((await asBob("POST", "/api/projects", { project_root: rootA })).body.code).toBe("project_root_overlaps");
    expect((await asHost("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
    // Now shared: the Host owner sees none of Alice's agents, and nobody writes agents there any more.
    const bobs = await asHost("GET", `/api/agents${at(rootA)}`);
    expect(bobs.body.code).toBe("project_root_not_owned");
    expect(JSON.stringify(bobs.body)).not.toContain("Helper of alice");
    expect((await asAlice("POST", `/api/agents/helper/archive${at(rootA)}`)).body.code).toBe("project_root_not_owned");
    expect(await exists(path.join(rootA, "agents", "helper.agent.yaml"))).toBe(true);
  });

  it("keeps function files to the owner of their root", async () => {
    const { hostRoot, rootA, asHost, asAlice, asBob } = await multiOwnerHost();
    expect((await asHost("POST", "/api/functions", { definition: functionDefinition("host_gate") })).status).toBe(201);
    expect((await asAlice("POST", `/api/functions${at(rootA)}`, { definition: functionDefinition("alice_gate") })).status).toBe(201);

    const noDefault = await asAlice("GET", "/api/functions");
    expect(noDefault.status).toBe(400);
    expect(noDefault.body.code).toBe("project_root_required");
    expect((await asBob("GET", `/api/functions${at(rootA)}`)).status).toBe(400);
    expect((await asBob("GET", `/api/functions${at(hostRoot)}`)).status).toBe(400);
    expect((await asBob("GET", `/api/functions${at("workspace")}`)).body.code).toBe("project_root_not_owned");
    expect((await asAlice("GET", `/api/functions${at(rootA)}`)).body.functions.map((f: { id: string }) => f.id)).toEqual(["alice_gate"]);
    expect((await asHost("GET", "/api/functions")).body.functions.map((f: { id: string }) => f.id)).toEqual(["host_gate"]);
  });

  it("keeps catalog channels of the default root to the Host owner", async () => {
    const { asHost, asAlice } = await multiOwnerHost();
    expect((await asHost("POST", "/api/agents", { definition: agentDefinition(HOST_OWNER) })).status).toBe(201);
    expect((await asHost("POST", "/api/channels", { target: "agent:helper", channel: "stable" })).status).toBe(200);
    const refused = await asAlice("POST", "/api/channels", { target: "agent:helper", channel: "stable" });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe("project_root_required");
    expect((await asAlice("GET", "/api/channels?target=agent:helper")).status).toBe(400);
  });

  it("refuses MCP agent and function tools on the default root for another owner", async () => {
    const { host, asHost, rootA } = await withEnv({ STAGEFLOW_MCP_STATELESS: "1" }, () => multiOwnerHost());
    expect((await asHost("POST", "/api/agents", { definition: agentDefinition(HOST_OWNER) })).status).toBe(201);

    const listed = await mcpAs(host, ALICE, "get_agent", {});
    expect(listed.isError).toBe(true);
    expect(listed.payload.code).toBe("project_root_required");
    const archived = await mcpAs(host, ALICE, "archive_agent", { id: "helper" });
    expect(archived.isError).toBe(true);
    expect((await mcpAs(host, ALICE, "get_function", {})).payload.code).toBe("project_root_required");
    expect((await mcpAs(host, BOB, "get_function", { project_root: rootA })).isError).toBe(true);
    expect((await mcpAs(host, BOB, "publish_channel", { target: "agent:helper", channel: "stable" })).payload.code).toBe("project_root_required");

    // The Host owner's own MCP calls still act on the default root.
    const mine = await mcpAs(host, HOST_OWNER, "get_agent", {});
    expect(mine.isError).toBe(false);
    expect(mine.payload.agents.map((agent: { id: string }) => agent.id)).toEqual(["helper"]);
  });

  it("never imports a hand-written file of another owner's root, even through the service", async () => {
    const { host, agents, rootA } = await multiOwnerHost();
    await writeFile(
      path.join(rootA, "agents", "dropped.agent.yaml"),
      "id: dropped\nname: Dropped\ninstructions: Secret instructions of alice.\nmodel:\n  id: faux-embedded/agent-model\n",
    );
    // Alice's root imports it for Alice; Bob's and the Host owner's stores never see it.
    expect((await caller(host, ALICE)("GET", `/api/agents${at(rootA)}`)).body.agents.map((a: { id: string }) => a.id)).toEqual(["dropped"]);
    expect(await agents.listDefinitions(BOB, agentProjectKey(rootA))).toEqual([]);
    expect(await agents.listDefinitions(HOST_OWNER, agentProjectKey(rootA))).toEqual([]);
  });

  it("gives another owner the default root the embedding Host names for it", async () => {
    const named = await realpath(await scratch("sf-iso-named-"));
    const { agents, asAlice, asBob, asHost } = await multiOwnerHost({
      defaultProjectRoot: (owner) => (owner.id === ALICE.id ? path.join(named, "alice") : undefined),
    });
    const created = await asAlice("POST", "/api/agents", { definition: agentDefinition(ALICE) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(await readdir(path.join(named, "alice", "agents"))).toEqual(["helper.agent.yaml"]);
    expect((await asAlice("GET", "/api/agents")).body.agents.map((a: { name: string }) => a.name)).toEqual(["Helper of alice"]);
    expect(await agents.listDefinitions(ALICE, agentProjectKey(path.join(named, "alice")))).toHaveLength(1);

    // Bob has none, and cannot reach Alice's named root; the Host owner keeps its own.
    expect((await asBob("GET", "/api/agents")).body.code).toBe("project_root_required");
    expect((await asBob("GET", `/api/agents${at(path.join(named, "alice"))}`)).status).toBe(400);
    expect((await asHost("GET", "/api/agents")).body.agents).toEqual([]);
  });
});

describe("a plain local Host with one owner", () => {
  it("keeps agents and functions on its default root with no project_root", async () => {
    const agents = new MemoryAgentStore();
    const root = await project("sf-iso-local-");
    const host = await startHost(root, agents, new MemoryTimerStore());
    const call = caller(host);
    expect((await call("POST", "/api/agents", { definition: agentDefinition(undefined) })).status).toBe(201);
    expect((await call("GET", "/api/agents")).body.agents).toHaveLength(1);
    expect((await call("POST", "/api/functions", { definition: functionDefinition("gate") })).status).toBe(201);
    expect((await call("GET", "/api/agents?project_root=workspace")).status).toBe(200);
    const other = await project("sf-iso-local-other-");
    await mkdir(path.join(other, "functions"), { recursive: true });
    expect((await call("POST", "/api/projects", { project_root: other })).status).toBe(200);
    expect((await call("GET", `/api/agents${at(other)}`)).status).toBe(200);
  });
});

describe("web chat links are claimed across the Host", () => {
  const takenBy = (body: Record<string, any>) => (body.issues ?? []).some((issue: { code: string; path: string }) => issue.code === "web_chat.slug_taken" && issue.path === "web_chat.slug");

  it("refuses another owner's link on create, save and file import, and keeps serving the first claimant", async () => {
    const { host, rootA, rootB, asAlice, asBob } = await multiOwnerHost();
    const slugA = await ownerAgent(host, ALICE, rootA);
    const pub = visitor(host);
    expect((await pub(slugA, "")).status).toBe(200);

    // Create with Alice's link.
    const created = await asBob("POST", `/api/agents${at(rootB)}`, { definition: agentDefinition(BOB, { web_chat: { enabled: true, slug: slugA } }) });
    expect(created.status).toBe(422);
    expect(created.body.code).toBe("agent.invalid");
    expect(takenBy(created.body)).toBe(true);
    expect(JSON.stringify(created.body)).not.toMatch(/alice/i);
    expect(await exists(path.join(rootB, "agents", "helper.agent.yaml"))).toBe(false);

    // Save with Alice's link.
    const slugB = await ownerAgent(host, BOB, rootB);
    const current = await asBob("GET", `/api/agents/helper${at(rootB)}`);
    const saved = await asBob("POST", `/api/agents/helper/save${at(rootB)}`, {
      baseRevision: current.body.agent.revision,
      definition: { ...current.body.definition, web_chat: { ...current.body.definition.web_chat, slug: slugA } },
    });
    expect(saved.status).toBe(422);
    expect(takenBy(saved.body)).toBe(true);
    expect(JSON.stringify(saved.body)).not.toMatch(/alice/i);

    // A hand-written file with Alice's link: kept, shown with the issue, not served; the rest of the root syncs.
    await writeFile(
      path.join(rootB, "agents", "copy.agent.yaml"),
      `id: copy\nname: Copy\ninstructions: Hi.\nenabled: true\nmodel:\n  id: ${PROVIDER}/${MODEL}\nweb_chat:\n  enabled: true\n  slug: ${slugA}\n`,
    );
    await writeFile(
      path.join(rootB, "agents", "fresh.agent.yaml"),
      `id: fresh\nname: Fresh\ninstructions: Hi.\nmodel:\n  id: ${PROVIDER}/${MODEL}\n`,
    );
    const listed = await asBob("GET", `/api/agents${at(rootB)}`);
    expect(listed.status).toBe(200);
    const byId = new Map(listed.body.agents.map((agent: { id: string }) => [agent.id, agent] as const));
    expect([...byId.keys()].sort()).toEqual(["copy", "fresh", "helper"]);
    expect(takenBy(byId.get("copy") as Record<string, any>)).toBe(true);
    expect(await exists(path.join(rootB, "agents", "copy.agent.yaml"))).toBe(true);

    // Alice's link still reaches Alice's agent; Bob's own link still reaches Bob's.
    const info = await pub(slugA, "");
    expect(info.status, info.text).toBe(200);
    expect(JSON.parse(info.text)).toMatchObject({ agent: { name: "Helper of alice" } });
    expect(JSON.parse((await pub(slugB, "")).text)).toMatchObject({ agent: { name: "Helper of bob" } });
    expect((await asAlice("GET", `/api/agents/helper${at(rootA)}`)).body.definition.web_chat.slug).toBe(slugA);
  });

  it("frees a link when its agent rotates it, and the next claim wins", async () => {
    const { host, rootA, rootB, asAlice, asBob } = await multiOwnerHost();
    const slugA = await ownerAgent(host, ALICE, rootA);
    await ownerAgent(host, BOB, rootB);
    const current = await asAlice("GET", `/api/agents/helper${at(rootA)}`);
    const rotated = await asAlice("POST", `/api/agents/helper/save${at(rootA)}`, {
      baseRevision: current.body.agent.revision,
      definition: { ...current.body.definition, web_chat: { ...current.body.definition.web_chat, slug: "" } },
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    const newSlug = rotated.body.definition.web_chat.slug as string;
    expect(newSlug).not.toBe(slugA);
    const pub = visitor(host);
    expect((await pub(newSlug, "")).status).toBe(200);
    expect((await pub(slugA, "")).status).toBe(404);

    const bobs = await asBob("GET", `/api/agents/helper${at(rootB)}`);
    const taken = await asBob("POST", `/api/agents/helper/save${at(rootB)}`, {
      baseRevision: bobs.body.agent.revision,
      definition: { ...bobs.body.definition, web_chat: { ...bobs.body.definition.web_chat, slug: slugA } },
    });
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(JSON.parse((await pub(slugA, "")).text)).toMatchObject({ agent: { name: "Helper of bob" } });
  });

  it("with generated links only, refuses a chosen link and still rotates", async () => {
    const { host, rootA, asAlice } = await multiOwnerHost({ webChat: { generatedSlugsOnly: true } });
    expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
    const chosen = await asAlice("POST", `/api/agents${at(rootA)}`, {
      definition: agentDefinition(ALICE, { web_chat: { enabled: true, slug: "chosenlinkchosenlink" } }),
    });
    expect(chosen.status).toBe(422);
    expect(chosen.body.issues.map((issue: { code: string }) => issue.code)).toContain("web_chat.slug_not_generated");

    const slug = await ownerAgent(host, ALICE, rootA);
    expect(slug).toMatch(/^[a-z0-9]{16,32}$/);
    const current = await asAlice("GET", `/api/agents/helper${at(rootA)}`);
    const keep = await asAlice("POST", `/api/agents/helper/save${at(rootA)}`, {
      baseRevision: current.body.agent.revision,
      definition: { ...current.body.definition, instructions: "Answer in one line." },
    });
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    expect(keep.body.definition.web_chat.slug).toBe(slug);
    const changed = await asAlice("POST", `/api/agents/helper/save${at(rootA)}`, {
      baseRevision: keep.body.agent.revision,
      definition: { ...keep.body.definition, web_chat: { ...keep.body.definition.web_chat, slug: "chosenlinkchosenlink" } },
    });
    expect(changed.status).toBe(422);
    expect(changed.body.issues.map((issue: { code: string }) => issue.code)).toContain("web_chat.slug_not_generated");
    const rotated = await asAlice("POST", `/api/agents/helper/save${at(rootA)}`, {
      baseRevision: keep.body.agent.revision,
      definition: { ...keep.body.definition, web_chat: { ...keep.body.definition.web_chat, slug: "" } },
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body.definition.web_chat.slug).not.toBe(slug);
    expect((await visitor(host)(rotated.body.definition.web_chat.slug, "")).status).toBe(200);
  });
});

describe("an owner's agents use that owner's functions", () => {
  const toolFunction = {
    id: "lookup",
    name: "Lookup",
    kind: "tool",
    source: "export default function execute(context) { return { echoed: context.input.q }; }\n",
    tool_name: "lookup_thing",
    tool_description: "Look a thing up.",
    input_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    capabilities: [],
    bindings: [],
  };

  it("pins the function revisions of the agent's own owner when a session opens", async () => {
    const { host, rootA, asAlice } = await multiOwnerHost();
    const stores = host.store;
    expect((await asAlice("POST", `/api/functions${at(rootA)}`, { definition: toolFunction })).status).toBe(201);
    const created = await asAlice("POST", `/api/agents${at(rootA)}`, {
      definition: agentDefinition(ALICE, { tools: { functions: [{ id: "lookup", grants: [] }] } }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await asAlice("POST", `/api/agents/helper/enable${at(rootA)}`)).status).toBe(200);
    const chat = await asAlice("POST", `/api/agents/helper/chat${at(rootA)}`, { message: "hi" });
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    const sessionId = chat.body.session.id as string;

    const pin = (owner: typeof ALICE) => stores.functions.getPin(owner, agentProjectKey(rootA), "session", sessionId, "lookup");
    expect(await pin(ALICE)).toMatchObject({ functionId: "lookup", revision: 1 });
    expect(await pin(HOST_OWNER)).toBeUndefined();
    expect(await pin(BOB)).toBeUndefined();
  });
});

describe("memories belong to the owner that made them (#285)", () => {
  it("keeps each owner's memories apart: list, create, read, write and attach", async () => {
    const { rootA, rootB, asHost, asAlice, asBob } = await multiOwnerHost();
    expect((await asHost("POST", "/api/memories", { id: "m1", description: "host notes" })).status).toBe(201);
    expect((await asAlice("POST", "/api/memories", { id: "m1", description: "alice notes" })).status).toBe(201);
    expect((await asAlice("PATCH", "/api/memories/m1", { body: "alice secret" })).status).toBe(200);
    expect((await asAlice("POST", "/api/memories", { id: "a-only", description: "only alice" })).status).toBe(201);

    const ids = async (call: typeof asAlice) => (await call("GET", "/api/memories")).body.memories.map((m: { id: string }) => m.id);
    expect(await ids(asHost)).toEqual(["m1"]);
    expect(await ids(asAlice)).toEqual(["a-only", "m1"]);
    expect(await ids(asBob)).toEqual([]);
    expect((await asBob("GET", "/api/memories/a-only")).status).toBe(404);
    expect((await asBob("PATCH", "/api/memories/m1", { body: "overwritten" })).status).toBe(404);
    expect((await asHost("GET", "/api/memories/m1")).body.description).toBe("host notes");
    expect((await asAlice("GET", "/api/memories/m1")).body.body).toBe("alice secret");

    // An agent may attach only its own owner's memories.
    const bobAgent = await asBob("POST", `/api/agents${at(rootB)}`, { definition: agentDefinition(BOB, { memories: ["a-only"] }) });
    expect(bobAgent.status).toBe(422);
    expect(bobAgent.body.issues).toEqual([expect.objectContaining({ code: "agent.memory_unavailable" })]);
    expect((await asAlice("POST", `/api/agents${at(rootA)}`, { definition: agentDefinition(ALICE, { memories: ["a-only"] }) })).status).toBe(201);
  });

  it("keeps a plain local Host's memories where they were", async () => {
    const root = await project("sf-iso-mem-local-");
    const host = await startHost(root, new MemoryAgentStore(), new MemoryTimerStore());
    const call = caller(host);
    expect((await call("POST", "/api/memories", { id: "notes", description: "local" })).status).toBe(201);
    const home = process.env.STAGEFLOW_HOME!;
    expect(await exists(path.join(home, "memories", "notes", "memory.yaml"))).toBe(true);
    expect((await call("GET", "/api/memories")).body.memories.map((m: { id: string }) => m.id)).toContain("notes");
  });
});

describe("saved browser logins belong to each owner (#286)", () => {
  it("lists only the request owner's profiles", async () => {
    const home = process.env.STAGEFLOW_HOME!;
    for (const [scope, name] of [["alice", "alice-work"], ["host", "host-work"]] as const) {
      await mkdir(path.join(home, "browser", scope, name, "profile"), { recursive: true });
      await mkdir(path.join(home, "browser", scope, name, "state"), { recursive: true });
    }
    onCleanup(() => rm(path.join(home, "browser"), { recursive: true, force: true }));
    const { asHost, asAlice, asBob } = await multiOwnerHost();
    const names = async (call: typeof asAlice) => {
      const listed = await call("GET", "/api/browser/profiles");
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      return (listed.body.profiles as Array<{ name: string; scope: string }>).map((p) => `${p.scope}/${p.name}`);
    };
    expect(await names(asAlice)).toEqual(["alice/alice-work"]);
    expect(await names(asHost)).toEqual(["host/host-work"]);
    expect(await names(asBob)).toEqual([]);
    expect((await asBob("GET", "/api/browser/profiles/alice-work")).status).toBe(404);
    expect((await asBob("DELETE", "/api/browser/profiles/alice-work")).status).toBe(404);
    expect(await names(asAlice)).toEqual(["alice/alice-work"]);
  });

  it("can be switched off: the capability says so and the profile routes refuse", async () => {
    await withEnv({ STAGEFLOW_DISABLED_CAPABILITIES: "browser_sessions" }, async () => {
      const { asAlice } = await multiOwnerHost();
      const caps = await asAlice("GET", "/api/capabilities");
      expect(caps.body.capabilities).toContainEqual({ id: "browser_sessions", available: false, reason: "disabled_by_host" });
      const refused = await asAlice("GET", "/api/browser/profiles");
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: "capability_disabled", capability: "browser_sessions" });
    });
  });
});
