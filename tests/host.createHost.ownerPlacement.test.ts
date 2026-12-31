import { cp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { AgentCard, Role, type Message, type Task } from "@a2a-js/sdk";
import { ClientFactory, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { afterEach, describe, expect, it } from "vitest";
import { ownerA2aBasePath, ownerA2aConfigFile } from "../src/a2a/ownerEndpoints.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  caller,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

afterEach(async () => {
  await runCleanups();
  await rm(path.dirname(ownerA2aConfigFile(globalStageflowHome(), ALICE)), { recursive: true, force: true });
});

async function invoke(base: string, token: string): Promise<Task> {
  const headers = { authorization: `Bearer ${token}` };
  const authenticated: typeof fetch = (input, init) =>
    fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } });
  const card = AgentCard.fromJSON(await (await fetch(`${base}/.well-known/agent-card.json`, { headers })).json());
  card.supportedInterfaces[0]!.url = `${base}/a2a`;
  const client = await new ClientFactory({ transports: [new JsonRpcTransportFactory({ fetchImpl: authenticated })] }).createFromAgentCard(card);
  const message: Message = {
    messageId: "m-placement",
    contextId: "",
    taskId: "",
    role: Role.ROLE_USER,
    parts: [{ content: { $case: "data", value: { contractVersion: 1, operation: "invoke", capability: "supplier_assessment", input: { supplier: "Northstar" } } }, metadata: undefined, filename: "", mediaType: "application/json" }],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
  return (await client.sendMessage({ tenant: "", message, configuration: undefined, metadata: undefined })) as Task;
}

describe("where another owner's run is placed", () => {
  it("runs an A2A publication in its own root when the owner has several", async () => {
    const host = await startHost(await project("sf-place-host-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
    const asAlice = caller(host, ALICE);
    const other = await project("sf-place-other-");
    const published = await project("sf-place-a2a-");
    await cp(path.resolve("tests/fixtures/a2a"), published, { recursive: true });
    for (const root of [other, published]) expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", "/api/a2a/enable", { public_url: new URL(host.url).origin })).status).toBe(200);
    const token = (await asAlice("POST", "/api/a2a/callers", { id: "acme" })).body.token as string;
    const created = await asAlice("POST", "/api/a2a/publications", {
      id: "supplier_assessment",
      name: "Assess a supplier",
      description: "Research a supplier.",
      project_root: published,
      pipeline: "supplier.pipeline.yaml",
      goal: "Assess.",
      allowed_callers: ["acme"],
      input_schema: "supplier.schema.json",
      results: { stage: "final_report", include_payload: true, artifacts: ["assessment.md"] },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const task = await invoke(`${host.url}${ownerA2aBasePath(ALICE)}`, token);
    expect(task.id).toBeTruthy();
    const runs = await host.store.listRuns(ALICE);
    expect(runs.map((run) => run.project_root)).toEqual([published]);
  });

  it("refuses a re-run whose root the owner no longer sees, or whose pipeline now leaves it", async () => {
    const host = await startHost(await project("sf-place-host-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
    const asBob = caller(host, BOB);
    const base = await realpath(await scratch("sf-place-rerun-"));
    const root = path.join(base, "bob");
    const outside = path.join(base, "outside");
    await cp(path.resolve("tests/fixtures/a2a"), root, { recursive: true });
    await cp(path.resolve("tests/fixtures/a2a"), outside, { recursive: true });
    await writeFile(path.join(root, "task.yaml"), "id: t\ngoal: g\ninput:\n  supplier: N\n");
    expect((await asBob("POST", "/api/projects", { project_root: root })).status).toBe(200);
    const started = await asBob("POST", "/api/runs", { project_root: root, pipeline: "supplier.pipeline.yaml", task: "task.yaml" });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    const rerun = () => asBob("POST", `/api/runs/${started.body.runId}/rerun`, {});

    await rm(path.join(root, "supplier.pipeline.yaml"));
    await symlink(path.join(outside, "supplier.pipeline.yaml"), path.join(root, "supplier.pipeline.yaml"));
    const linked = await rerun();
    expect(linked.body.code, JSON.stringify(linked.body)).toBe("project_root_not_owned");

    expect((await asBob("DELETE", `/api/projects?project_root=${encodeURIComponent(root)}`)).status).toBe(200);
    const gone = await rerun();
    expect(gone.body.code, JSON.stringify(gone.body)).toBe("project_root_not_owned");
  });

  it("keeps the workspace hidden from an owner whose default root the Host cannot name right now", async () => {
    const base = await realpath(await scratch("sf-place-named-"));
    let failing = true;
    const host = await startHost(await project("sf-place-host-"), new MemoryAgentStore(), new MemoryTimerStore(), {
      resolveOwner,
      defaultProjectRoot: (owner) => {
        if (failing) throw new Error("unavailable");
        return path.join(base, owner.id);
      },
    });
    const listed = async () => {
      const health = await caller(host, ALICE)("GET", "/api/health");
      expect(health.status).toBe(200);
      return (health.body.catalog_roots as Array<{ kind: string; project_root: string }>).map((root) => root.project_root);
    };
    expect(await listed()).not.toContain("workspace");
    expect((await caller(host, ALICE)("GET", "/api/tasks?project_root=workspace")).status).toBeGreaterThanOrEqual(400);
    failing = false;
    await mkdir(path.join(base, "alice"), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await listed()).toEqual([path.join(base, "alice")]);
  });
});
