import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAuthorSessionStore } from "../src/agents/authorSessionStore.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  agentDefinition,
  ALICE,
  BOB,
  caller,
  memoryStores,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

const listed = (dir: string) => readdir(dir).catch(() => [] as string[]);

afterEach(async () => {
  await runCleanups();
  await rm(path.join(globalStageflowHome(), "agents"), { recursive: true, force: true });
  await rm(path.join(globalStageflowHome(), "owners"), { recursive: true, force: true });
});

async function embeddedHost() {
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  const authorSessions = new MemoryAuthorSessionStore();
  const host = await startHost(await project("sf-off-disk-host-"), agents, timers, {
    resolveOwner,
    stores: { ...memoryStores(await scratch("sf-off-disk-ws-"), agents, timers), authorSessions },
  });
  return { host, authorSessions, asAlice: caller(host, ALICE), asBob: caller(host, BOB) };
}

describe("agent conversations on a Host with injected stores", () => {
  it("keeps no Pi session transcript on the Host's disk", async () => {
    const { asAlice } = await embeddedHost();
    const root = await project("sf-off-disk-a-");
    const at = `?project_root=${encodeURIComponent(root)}`;
    expect((await asAlice("POST", "/api/projects", { project_root: root })).status).toBe(200);
    expect((await asAlice("POST", `/api/agents${at}`, { definition: agentDefinition(ALICE) })).status).toBe(201);
    expect((await asAlice("POST", `/api/agents/helper/enable${at}`)).status).toBe(200);
    const first = await asAlice("POST", `/api/agents/helper/chat${at}`, { message: "hi" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // A second turn continues the conversation from the stored messages.
    const second = await asAlice("POST", `/api/agents/helper/chat${at}`, { message: "and again", sessionId: first.body.session.id });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await listed(path.join(globalStageflowHome(), "agents", "pi-sessions"))).toEqual([]);
  });

  it("keeps Agent Author sessions and drafts in the injected store, per owner", async () => {
    const { authorSessions, asAlice, asBob } = await embeddedHost();
    const created = await asAlice("POST", "/api/agent-author/sessions", { draft: { name: "Scout" } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = created.body.id as string;
    expect((await authorSessions.get(ALICE, id))?.draft).toEqual({ name: "Scout" });
    expect(await listed(path.join(globalStageflowHome(), "agents", "author-sessions"))).toEqual([]);

    expect((await asAlice("GET", "/api/agent-author/sessions")).body.drafts.map((d: { id: string }) => d.id)).toEqual([id]);
    // Another owner neither lists, reads, changes nor deletes it.
    expect((await asBob("GET", "/api/agent-author/sessions")).body.drafts).toEqual([]);
    expect((await asBob("GET", `/api/agent-author/sessions/${id}`)).status).toBe(404);
    expect((await asBob("PUT", `/api/agent-author/sessions/${id}`, { draft: { name: "Taken" } })).status).toBe(404);
    expect((await asBob("DELETE", `/api/agent-author/sessions/${id}`)).status).toBe(404);
    expect((await asAlice("GET", `/api/agent-author/sessions/${id}`)).body.draft).toEqual({ name: "Scout" });
    expect((await asAlice("DELETE", `/api/agent-author/sessions/${id}`)).status).toBe(200);
    expect(await authorSessions.get(ALICE, id)).toBeUndefined();
  });
});
