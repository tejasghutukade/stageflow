import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { afterEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { createServer, type Server } from "node:http";
import { createMcpHttpHandler, type McpHttpHandler } from "../src/mcp/server.js";
import { createRunChangeBus } from "../src/runtime/runChangeBus.js";
import type { RunDetail, RunStore } from "../src/runstore/port.js";

function detail(status: RunDetail["status"]): RunDetail {
  return {
    run_id: "run-1",
    pipeline_id: "p",
    status,
    created_at: "2026-01-01T00:00:00.000Z",
    binding: { kind: "unbound" },
    task_yaml: "id: t\ngoal: g\n",
    stages: [],
    pipeline_track: { nodes: [], edges: [] },
    feedback_loops: [],
  } as RunDetail;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

describe("wait_run over the MCP transport", () => {
  let httpServer: Server | undefined;
  let handler: McpHttpHandler | undefined;
  let reads = 0;
  let status: RunDetail["status"] = "running";

  afterEach(async () => {
    if (handler) await handler.close();
    if (httpServer) {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    httpServer = undefined;
    handler = undefined;
    reads = 0;
    status = "running";
  });

  async function start(): Promise<{ base: string; sessionId: string }> {
    const store = {
      readRunOwnerAllOwners: async () => LOCAL_OWNER,
      readRunMeta: async () => ({ ownerScope: LOCAL_OWNER.id }),
      readRun: async () => {
        reads += 1;
        return detail(status);
      },
    } as unknown as RunStore;
    handler = createMcpHttpHandler({
      manager: {} as never,
      store,
      cwd: process.cwd(),
      runChangeBus: createRunChangeBus(),
    });
    httpServer = createServer((req, res) => {
      void runWithOwner(LOCAL_OWNER, () => handler!.handle(req, res)).catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end(String(err));
        }
      });
    });
    await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("no addr");
    const base = `http://127.0.0.1:${address.port}`;
    const init = await fetch(`${base}/mcp?toolsets=all`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });
    await init.text();
    const sessionId = init.headers.get("mcp-session-id")!;
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    return { base, sessionId };
  }

  function callWait(
    base: string,
    sessionId: string,
    until: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    return fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": sessionId },
      signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "wait_run",
          arguments: { runId: "run-1", timeout_ms: 30_000, until },
        },
      }),
    });
  }

  async function expectPollingStops(): Promise<void> {
    await sleep(300);
    const before = reads;
    await sleep(800);
    expect(reads).toBe(before);
  }

  it("a client disconnect stops the polling", async () => {
    const { base, sessionId } = await start();
    const controller = new AbortController();
    const pending = callWait(base, sessionId, "terminal", controller.signal).catch(() => undefined);
    await sleep(600);
    expect(reads).toBeGreaterThan(1);
    controller.abort();
    await pending;
    await expectPollingStops();
  });

  it("notifications/cancelled stops the polling and ends the stream without a reply", async () => {
    const { base, sessionId } = await start();
    const res = await callWait(base, sessionId, "terminal");
    const reader = res.body!.getReader();
    await sleep(600);
    expect(reads).toBeGreaterThan(1);
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 7, reason: "stop" },
      }),
    });
    let text = "";
    const decoder = new TextDecoder();
    const ended = await Promise.race([
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return true;
          text += decoder.decode(value);
        }
      })(),
      sleep(3_000).then(() => false),
    ]);
    expect(ended).toBe(true);
    expect(text).not.toContain('"result"');
    await expectPollingStops();
  });

  it("abortWaits resolves a pending wait with host_shutting_down", async () => {
    const { base, sessionId } = await start();
    const pending = callWait(base, sessionId, "terminal");
    await sleep(600);
    handler!.abortWaits!();
    const res = await pending;
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "))!;
    const message = JSON.parse(line.slice(6)) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(message.result.isError).toBe(true);
    expect(JSON.parse(message.result.content[0]!.text)).toMatchObject({
      code: "host_shutting_down",
      status: 503,
    });
    await expectPollingStops();
  });

  it("a cancelled run ends a terminal wait", async () => {
    status = "cancelled";
    const { base, sessionId } = await start();
    const res = await callWait(base, sessionId, "terminal");
    const text = await res.text();
    expect(text).toContain("already");
  });
});
