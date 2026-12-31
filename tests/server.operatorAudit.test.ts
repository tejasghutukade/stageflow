import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StageHandle, StagePort, StageRunResult } from "../src/agent/port.js";
import { runStageViaOpen } from "../src/agent/port.js";
import { formatRunShow } from "../src/cli/runShow.js";
import { createLogger } from "../src/logging/logger.js";
import { runWithAccess } from "../src/owner/access.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { registerControlTools } from "../src/mcp/controlTools.js";
import type { McpToolDeps } from "../src/mcp/deps.js";
import { projectRun } from "../src/projection/projectRun.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { RunManager } from "../src/runtime/runManager.js";
import { runWithRequestAuth } from "../src/server/requestAuthContext.js";
import type { Json } from "../src/server/routeSupport.js";
import { handleRunControlRoutes } from "../src/server/runControlRoutes.js";
import { operatorActionText } from "../src/types/operatorActor.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";

const ABANDON_REASON = "process_interrupted: operator abandoned stage";
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A stage whose model call runs until its session is closed. */
function slowAgent(): StagePort {
  const agent: StagePort = {
    openStage(input): StageHandle {
      let finish: (result: StageRunResult) => void = () => undefined;
      const done = new Promise<StageRunResult>((resolve) => {
        finish = resolve;
      });
      return {
        stageId: input.stage.id,
        async next() {
          return { status: "completed", result: await done };
        },
        deliverAnswer() {},
        async close() {
          finish({ ok: true, envelope: okEnvelope("closed") });
        },
      };
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return agent;
}

async function setup(engine: "current" | "next", agent: StagePort = slowAgent()) {
  const root = await mkdtemp(path.join(tmpdir(), "sf-op-audit-"));
  roots.push(root);
  const store = createRunStore({ rootDir: root });
  const manager = new RunManager({
    entryOwner: LOCAL_OWNER,
    agent,
    store,
    cwd: FIXTURES_ROOT,
    executionMode: "inprocess",
    ...(engine === "next" ? { engine: "next" as const } : {}),
  });
  const lines: string[] = [];
  const auditLog = createLogger({ level: "info", format: "json", write: (line) => lines.push(line) });
  const json: Json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // What the Host sets up for a request with a named token and a resolver that names the person.
    void runWithRequestAuth({ scope: "manage", caller_id: "ops-token", surface: "rest" }, () =>
      runWithAccess({ scope: "manage", actor: { id: "u-7", name: "Robin", scope: "manage" } }, () =>
        runWithOwner(LOCAL_OWNER, () =>
          handleRunControlRoutes(req, req.method ?? "GET", url.pathname, url, { store, manager, cwd: FIXTURES_ROOT, auditLog }, res, json),
        ),
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((done) => server.close(() => done())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (pathname: string, body: unknown = {}) =>
    fetch(`${base}${pathname}`, { method: "POST", headers: { "x-stageflow-client": "console" }, body: JSON.stringify(body) });
  const audits = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry.event === "audit");
  return { store, manager, post, audits };
}

async function poll(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startRunning(engine: "current" | "next") {
  const host = await setup(engine);
  const started = await host.manager.startRun({ owner: LOCAL_OWNER, task: SAMPLE_TASK, pipeline: SINGLE_PIPELINE, projectRoot: FIXTURES_ROOT });
  if (!started.ok) throw new Error(JSON.stringify(started));
  await poll(async () => (await host.store.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "running");
  return { ...host, runId: started.runId };
}

describe.each(["current", "next"] as const)("who changed a run (%s engine)", (engine) => {
  it("records who abandoned a stage once, on the run and in the audit log", async () => {
    const { store, post, audits, runId } = await startRunning(engine);
    const response = await post(`/api/runs/${runId}/stages/clarify/abandon`);
    expect(response.status, await response.clone().text()).toBe(202);
    await poll(async () => (await store.readRunMeta(LOCAL_OWNER, runId)).status === "failed");
    // Give a second writer the chance to add its row.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const actor = { caller_id: "ops-token", surface: "rest", client: "console", actor_id: "u-7", actor_name: "Robin" };
    const failed = (await store.listStageEvents(LOCAL_OWNER, runId, "clarify")).filter((event) => event.event === "failed");
    expect(failed).toEqual([expect.objectContaining({ reason: ABANDON_REASON, actor })]);

    const detail = await store.readRun(LOCAL_OWNER, runId);
    expect(projectRun(detail).failed_by).toEqual({ ...actor, at: failed[0]!.at });
    expect(formatRunShow(detail)).toContain(`Abandoned by Robin via console at ${failed[0]!.at}`);
    expect(audits()).toEqual([
      expect.objectContaining({
        action: "abandon_stage",
        caller_id: "ops-token",
        surface: "rest",
        client: "console",
        actor_id: "u-7",
        target_run_id: runId,
        target_stage_id: "clarify",
        outcome: "ok",
      }),
    ]);
  });

  it("records who cancelled a run", async () => {
    const { store, post, audits, runId } = await startRunning(engine);
    expect((await post(`/api/runs/${runId}/cancel`, { reason: "stop" })).status).toBe(202);
    await poll(async () => (await store.listStageEvents(LOCAL_OWNER, runId, "clarify")).some((event) => event.event === "failed"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const failed = (await store.listStageEvents(LOCAL_OWNER, runId, "clarify")).filter((event) => event.event === "failed");
    expect(failed).toEqual([expect.objectContaining({ actor: expect.objectContaining({ actor_id: "u-7" }) })]);
    expect(audits()).toEqual([expect.objectContaining({ action: "cancel_run", target_run_id: runId, outcome: "ok" })]);
  });
});

/** Fails the first attempt; later ones run until closed. */
function failsOnceAgent(): StagePort {
  const slow = slowAgent();
  let opens = 0;
  const agent: StagePort = {
    openStage(input) {
      opens += 1;
      if (opens === 1) throw new Error("scripted failure");
      return slow.openStage(input);
    },
    runStage(input) {
      return runStageViaOpen(agent, input);
    },
  };
  return agent;
}

describe.each(["current", "next"] as const)("retry then abandon (%s engine)", (engine) => {
  it("records who retried, and one failure for the abandoned retry", async () => {
    const { store, manager, post } = await setup(engine, failsOnceAgent());
    const started = await manager.startRun({ owner: LOCAL_OWNER, task: SAMPLE_TASK, pipeline: SINGLE_PIPELINE, projectRoot: FIXTURES_ROOT });
    if (!started.ok) throw new Error(JSON.stringify(started));
    const runId = started.runId;
    await started.done;

    const retry = await post(`/api/runs/${runId}/stages/clarify/retry`);
    expect(retry.status, await retry.clone().text()).toBe(202);
    await poll(async () => (await store.readRun(LOCAL_OWNER, runId)).stages[0]?.status === "running");
    const robin = expect.objectContaining({ actor_id: "u-7", client: "console" });
    if (engine === "next") {
      const events = await store.runEvents!.read(LOCAL_OWNER, runId);
      expect(events.map((entry) => entry.event)).toContainEqual(expect.objectContaining({ type: "RetryRequested", actor: robin }));
    } else {
      expect(await store.listStageEvents(LOCAL_OWNER, runId, "clarify", 2)).toContainEqual(
        expect.objectContaining({ event: "retry_requested", actor: robin }),
      );
    }

    expect((await post(`/api/runs/${runId}/stages/clarify/abandon`)).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const failed = (await store.listStageEvents(LOCAL_OWNER, runId, "clarify", 2)).filter((event) => event.event === "failed");
    expect(failed).toEqual([expect.objectContaining({ reason: ABANDON_REASON, actor: robin })]);
  });
});

describe("audit records for operator routes", () => {
  it("audits every run-changing route, refused ones included", async () => {
    const { post, audits } = await setup("current");
    await post("/api/runs/nope/stages/s/answer", { promptId: "p", kind: "free_text", text: "x" });
    await post("/api/runs/nope/stages/s/feedback-decision", { decision: "abandon" });
    await post("/api/runs/nope/stages/s/retry");
    await post("/api/runs/nope/stages/s/resume");
    await post("/api/runs/nope/stages/s/recovery");
    await post("/api/runs/nope/stages/s/recovery/stop");
    await post("/api/runs/nope/stages/s/abandon");
    expect(audits().map((entry) => [entry.action, entry.outcome, entry.target_stage_id])).toEqual(
      ["answer_gate", "decide_feedback_loop", "retry_stage", "resume_stage", "recover_stage", "stop_recovery", "abandon_stage"].map(
        (action) => [action, "error", "s"],
      ),
    );
  });

  it("audits an MCP abandon and records its actor", async () => {
    const { store, manager, runId } = await startRunning("current");
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const tools = new Map<string, (input: Record<string, string>) => Promise<unknown>>();
    const server = { registerTool: (name: string, _config: unknown, handler: never) => tools.set(name, handler) };
    registerControlTools(server as unknown as McpServer, { manager, store, cwd: FIXTURES_ROOT } as McpToolDeps);
    try {
      await runWithOwner(LOCAL_OWNER, () => tools.get("abandon_stage")!({ runId, stageId: "clarify" }));
    } finally {
      spy.mockRestore();
    }
    const audit = written.find((line) => line.includes("abandon_stage"));
    expect(audit).toContain("mcp");
    expect(audit).toContain("clarify");
    const failed = (await store.listStageEvents(LOCAL_OWNER, runId, "clarify")).filter((event) => event.event === "failed");
    expect(failed).toEqual([expect.objectContaining({ actor: { caller_id: null, surface: "mcp" } })]);
  });

  it("audits run GC over HTTP and MCP when it executes, not on a dry run", async () => {
    const { store, manager, post, audits } = await setup("current");
    expect((await post("/api/runs/gc")).status).toBe(200);
    expect(audits()).toEqual([]);
    expect((await post("/api/runs/gc", { execute: true })).status).toBe(200);
    expect(audits()).toEqual([
      expect.objectContaining({ action: "gc_runs", caller_id: "ops-token", surface: "rest", client: "console", actor_id: "u-7", outcome: "ok" }),
    ]);

    const tools = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
    const server = { registerTool: (name: string, _config: unknown, handler: never) => tools.set(name, handler) };
    registerControlTools(server as unknown as McpServer, { manager, store, cwd: FIXTURES_ROOT } as McpToolDeps);
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const gc = (execute: boolean) =>
      runWithAccess({ scope: "manage", actor: { id: "u-7", scope: "manage" } }, () =>
        runWithOwner(LOCAL_OWNER, () => tools.get("delete_runs")!({ gc: true, execute })),
      );
    const records = () => written.filter((line) => line.includes("gc_runs"));
    try {
      await gc(false);
      expect(records()).toEqual([]);
      await gc(true);
    } finally {
      spy.mockRestore();
    }
    expect(records()).toHaveLength(1);
    expect(records()[0]).toContain("mcp");
    expect(records()[0]).toContain("u-7");
  });

  it("names an unauthenticated caller as such", () => {
    expect(operatorActionText(ABANDON_REASON, { caller_id: null, surface: "mcp" }, "T")).toBe(
      "Abandoned by unauthenticated via mcp at T",
    );
  });
});
