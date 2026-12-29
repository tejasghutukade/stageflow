import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type OwnerResolver, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import { ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { withEnv } from "./helpers/withEnv.js";

const OWNER_HEADER = "x-test-owner";
const HOST = ownerScope("host");
const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function project(): Promise<string> {
  const root = await scratch("sf-multi-owner-");
  for (const dir of ["pipelines", "stages", "tasks"]) {
    await cp(path.join(FIXTURES_ROOT, dir), path.join(root, dir), { recursive: true });
  }
  return root;
}

/** Owner from a request header; Host-level work runs as `host`; a request without the header has no owner. */
const resolveOwner: OwnerResolver = ({ surface, request }) => {
  if (surface === "system") return HOST;
  const id = request?.headers[OWNER_HEADER];
  return typeof id === "string" ? ownerScope(id) : undefined;
};

function as(owner: OwnerScope | undefined): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(owner !== undefined ? { [OWNER_HEADER]: owner.id } : {}),
  };
}

async function api(host: StageflowHost, owner: OwnerScope | undefined, route: string, init: RequestInit = {}) {
  const res = await fetch(`${host.url}${route}`, { ...init, headers: { ...as(owner), ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function mcp(host: StageflowHost, owner: OwnerScope | undefined, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${host.mcpUrl}?toolsets=all`, {
    method: "POST",
    headers: { ...as(owner), Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, isError: true, payload: null };
  const data = text.split("\n").find((line) => line.startsWith("data: ")) ?? `data: ${text}`;
  const message = JSON.parse(data.slice("data: ".length)) as {
    result?: { content?: Array<{ text: string }>; isError?: boolean };
  };
  const content = message.result?.content?.[0]?.text ?? "";
  let payload: Record<string, unknown> | null = null;
  try {
    payload = content ? (JSON.parse(content) as Record<string, unknown>) : null;
  } catch {
    payload = { text: content };
  }
  return { status: res.status, isError: message.result?.isError === true, payload };
}

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("one Host serving two owners on the in-memory kernel stores", () => {
  it("keeps each owner's runs, gates, artifacts and events from the other, and refuses a request with no owner", async () => {
    await withEnv({ SF_ENGINE: "next", STAGEFLOW_MCP_STATELESS: "1" }, async () => {
      const rootDir = await project();
      const run = new MemoryRunStore({ workspaceRoot: await scratch("sf-multi-owner-ws-") });
      await run.ensureProject(ALICE, rootDir);
      await run.ensureProject(BOB, rootDir);
      const runEvents = new MemoryRunEventStore({ runs: run });
      const prompt: AskOperatorPrompt = { kind: "free_text", id: "prompt-1", message: "Name the module" };
      const agent = stageKeyedAgent({
        clarify: [
          { type: "wait_then_emit", waitRequests: [prompt], envelope: okEnvelope("clarify") },
          { type: "wait_then_emit", waitRequests: [prompt], envelope: okEnvelope("clarify") },
        ],
      });
      const host = await createHost({
        stores: { run, runEvents, revisions: run.revisions, timers: new MemoryTimerStore(), inboundEvents: new MemoryInboundEventStore() },
        blobs: new MemoryBlobStore(),
        agent,
        rootDir,
        cwd: rootDir,
        listen: { port: 0 },
        uiDistDir: path.join(rootDir, "no-ui"),
        resolveOwner,
      });
      cleanups.push(() => host.close());

      const start = async (owner: OwnerScope): Promise<string> => {
        const started = await api(host, owner, "/api/runs", {
          method: "POST",
          body: JSON.stringify({
            project_root: rootDir,
            pipeline: "pipelines/single.pipeline.yaml",
            task: "tasks/sample.task.yaml",
          }),
        });
        expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
        return String(started.body.runId);
      };
      const [aliceRun, bobRun] = await Promise.all([start(ALICE), start(BOB)]);
      for (const [owner, id] of [[ALICE, aliceRun], [BOB, bobRun]] as const) {
        await poll(async () => (await run.readRun(owner, id)).stages[0]?.status === "waiting_for_input", `gate opens on ${id}`);
      }
      expect((await run.readRunMeta(ALICE, aliceRun)).ownerScope).toBe(ALICE.id);
      expect((await run.readRunMeta(BOB, bobRun)).ownerScope).toBe(BOB.id);
      await expect(run.readRunMeta(ALICE, bobRun)).rejects.toThrow(`Run not found: ${bobRun}`);

      // A request with no owner is refused, on the API and on /mcp.
      expect((await api(host, undefined, "/api/runs")).status).toBe(401);
      expect((await api(host, undefined, "/api/runs")).body.code).toBe("owner_required");
      expect((await mcp(host, undefined, "get_run")).status).toBe(401);

      // Lists show only the caller's own runs and gates.
      const listed = async (owner: OwnerScope) =>
        ((await api(host, owner, "/api/runs")).body.runs as Array<{ run_id: string }>).map((r) => r.run_id);
      expect(await listed(ALICE)).toEqual([aliceRun]);
      expect(await listed(BOB)).toEqual([bobRun]);
      expect(((await mcp(host, ALICE, "get_run")).payload.runs as Array<{ run_id: string }>).map((r) => r.run_id)).toEqual([aliceRun]);
      const waiting = await mcp(host, ALICE, "list_waiting");
      expect(JSON.stringify(waiting.payload)).toContain(aliceRun);
      expect(JSON.stringify(waiting.payload)).not.toContain(bobRun);

      // Bob's run, gate, artifacts and events look like no run at all to Alice.
      const hidden = [
        ["GET", `/api/runs/${bobRun}`],
        ["GET", `/api/runs/${bobRun}/artifact?stage=clarify&path=out.md`],
        ["GET", `/api/runs/${bobRun}/export`],
        ["GET", `/api/runs/${bobRun}/stages/clarify/live-view/events`],
        ["POST", `/api/runs/${bobRun}/stages/clarify/answer`],
        ["POST", `/api/runs/${bobRun}/cancel`],
        ["DELETE", `/api/runs/${bobRun}?force=true`],
      ] as const;
      for (const [method, route] of hidden) {
        const res = await api(host, ALICE, route, {
          method,
          ...(method === "POST" ? { body: JSON.stringify({ promptId: "prompt-1", kind: "free_text", text: "x" }) } : {}),
        });
        expect(res.status, `${method} ${route}`).toBe(404);
        expect(JSON.stringify(res.body), `${method} ${route}`).not.toContain(BOB.id);
      }
      for (const [name, args] of [
        ["get_run", { runId: bobRun }],
        ["get_stage", { runId: bobRun, stageId: "clarify", view: "events" }],
        ["list_waiting", { runId: bobRun }],
        ["answer_gate", { runId: bobRun, stageId: "clarify", answer: { promptId: "prompt-1", kind: "free_text", text: "x" } }],
        ["cancel_run", { runId: bobRun, reason: "x" }],
        ["wait_run", { runId: bobRun, timeout_ms: 10 }],
      ] as const) {
        const res = await mcp(host, ALICE, name, args);
        expect(res.isError, name).toBe(true);
        expect(res.payload?.status, `${name}: ${JSON.stringify(res.payload)}`).toBe(404);
      }
      await expect(runEvents.read(ALICE, bobRun)).rejects.toMatchObject({ code: "EVENT_RUN_NOT_FOUND" });
      expect((await runEvents.read(BOB, bobRun)).map((item) => item.event.type)).toContain("RunStarted");

      // Nothing Alice tried reached Bob's run: his gate is still open and answers for him.
      expect((await run.readRun(BOB, bobRun)).status).toBe("running");
      expect((await run.readRun(BOB, bobRun)).stages[0]?.status).toBe("waiting_for_input");
      const answer = (owner: OwnerScope, id: string) =>
        api(host, owner, `/api/runs/${id}/stages/clarify/answer`, {
          method: "POST",
          body: JSON.stringify({ promptId: "prompt-1", kind: "free_text", text: owner.id }),
        });
      expect((await answer(BOB, bobRun)).status).toBe(202);
      await poll(async () => (await run.readRun(BOB, bobRun)).status === "succeeded", "bob's run");

      // Alice cancels her own run.
      expect((await api(host, ALICE, `/api/runs/${aliceRun}`)).status).toBe(200);
      expect((await api(host, ALICE, `/api/runs/${aliceRun}/cancel`, { method: "POST", body: JSON.stringify({ reason: "done" }) })).status).toBeLessThan(300);
      await poll(async () => (await run.readRun(ALICE, aliceRun)).status === "cancelled", "alice's run cancelled");
      expect((await api(host, BOB, `/api/runs/${aliceRun}`)).status).toBe(404);
    });
  });

  it("keeps an MCP session to the owner that opened it", async () => {
    const rootDir = await project();
    const run = new MemoryRunStore({ workspaceRoot: await scratch("sf-multi-owner-ws-") });
    const host = await createHost({
      stores: {
        run,
        runEvents: new MemoryRunEventStore({ runs: run }),
        revisions: run.revisions,
        timers: new MemoryTimerStore(),
        inboundEvents: new MemoryInboundEventStore(),
      },
      blobs: new MemoryBlobStore(),
      agent: stageKeyedAgent({}),
      rootDir,
      cwd: rootDir,
      listen: { port: 0 },
      uiDistDir: path.join(rootDir, "no-ui"),
      resolveOwner,
    });
    cleanups.push(() => host.close());
    const post = (owner: OwnerScope, body: unknown, sessionId?: string) =>
      fetch(host.mcpUrl, {
        method: "POST",
        headers: {
          ...as(owner),
          Accept: "application/json, text/event-stream",
          ...(sessionId !== undefined ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(body),
      });
    const opened = await post(ALICE, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(opened.status).toBe(200);
    const sessionId = opened.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await opened.text();
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };

    const stolen = await post(BOB, list, sessionId!);
    expect(stolen.status).toBe(404);
    await stolen.text();
    const own = await post(ALICE, list, sessionId!);
    expect(own.status).toBe(200);
    await own.text();
  });
});

describe("DELETE /api/projects on a Host serving two owners", () => {
  it("removes only the request owner's registration and leaves the other owner's", async () => {
    const rootDir = await project();
    const shared = await scratch("sf-multi-owner-unreg-");
    const run = new MemoryRunStore({ workspaceRoot: await scratch("sf-multi-owner-unreg-ws-") });
    const key = await run.ensureProject(ALICE, shared);
    await run.ensureProject(BOB, shared);
    const host = await createHost({
      stores: { run, revisions: run.revisions, timers: new MemoryTimerStore(), inboundEvents: new MemoryInboundEventStore() },
      blobs: new MemoryBlobStore(),
      agent: stageKeyedAgent({}),
      rootDir,
      cwd: rootDir,
      listen: { port: 0 },
      uiDistDir: path.join(rootDir, "no-ui"),
      resolveOwner,
    });
    cleanups.push(() => host.close());

    const removed = await api(host, BOB, `/api/projects?project_root=${encodeURIComponent(key)}`, { method: "DELETE" });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await run.listRegisteredProjects(BOB)).toEqual([]);
    expect(await run.listRegisteredProjects(ALICE)).toEqual([key]);
    const again = await api(host, BOB, `/api/projects?project_root=${encodeURIComponent(key)}`, { method: "DELETE" });
    expect(again.status).toBe(404);
    expect(await run.listRegisteredProjects(ALICE)).toEqual([key]);
  });
});
