import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildDebugBundle } from "../src/runstore/debugBundle.js";
import { runRunsCommand } from "../src/cli/runsCommand.js";
import { createLogger } from "../src/logging/logger.js";
import { RunManager } from "../src/runtime/runManager.js";
import { handleRunControlRoutes } from "../src/server/runControlRoutes.js";
import { handleRunReadRoutes } from "../src/server/runReadRoutes.js";
import type { Json } from "../src/server/routeSupport.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";

const roots: string[] = [];

afterEach(async () => {
  delete process.env.SF_ENGINE;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SF_ENGINE=next operator actions", () => {
  it("retries a failed stage over HTTP and the read surfaces stay on the run tables", async () => {
    process.env.SF_ENGINE = "next";
    const root = await mkdtemp(path.join(tmpdir(), "sf-next-op-"));
    roots.push(root);
    const store = createRunStore({ rootDir: root });
    const agent = stageKeyedAgent({
      clarify: [
        { type: "throw", message: "scripted failure" },
        { type: "emit", envelope: okEnvelope("clarify") },
      ],
    });
    const manager = new RunManager({
      agent,
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 4,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: SINGLE_PIPELINE,
      task: SAMPLE_TASK,
      projectRoot: FIXTURES_ROOT,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const outcome = await started.done;
    expect(outcome?.outcome, JSON.stringify(outcome)).toBe("failed");
    expect((await store.readRunMeta(started.runId)).engine).toBe("next");

    const { base, close } = await listen(manager, store, FIXTURES_ROOT);
    try {
      const retry = await fetch(`${base}/api/runs/${started.runId}/stages/clarify/retry`, { method: "POST", body: "{}" });
      const retryText = await retry.text();
      const detail = await store.readRun(started.runId);
      expect(retry.status, `${retryText} stages=${JSON.stringify(detail.stages.map((stage) => ({ id: stage.stage_id, status: stage.status })))} outcome=${JSON.stringify(outcome)}`).toBe(202);
      const retryBody = JSON.parse(retryText) as { runId: string; stageId: string; attemptIndex: number };
      expect(retryBody).toMatchObject({ runId: started.runId, stageId: "clarify" });
      expect(retryBody.attemptIndex).toBeGreaterThan(1);
      const deadline = Date.now() + 20_000;
      let status = "";
      while (Date.now() < deadline) {
        status = (await store.readRun(started.runId)).status;
        if (status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(status).toBe("succeeded");

      const got = await fetch(`${base}/api/runs/${started.runId}`);
      expect(got.status).toBe(200);
      expect(await got.json()).toMatchObject({ run_id: started.runId, status: "succeeded" });

      const lines: string[] = [];
      const code = await runRunsCommand(["show", "--run", started.runId, "--json"], {
        cwd: FIXTURES_ROOT,
        store,
        io: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
      });
      expect(code).toBe(0);
      expect(JSON.parse(lines.join("\n"))).toMatchObject({ run_id: started.runId, status: "succeeded" });

      const bundle = await buildDebugBundle(store, started.runId);
      expect(JSON.stringify(bundle)).toContain(started.runId);

      const cancel = await fetch(`${base}/api/runs/${started.runId}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "too late" }),
      });
      expect(cancel.status).toBe(409);
    } finally {
      await close();
    }
  });
});

function listen(manager: RunManager, store: ReturnType<typeof createRunStore>, cwd: string) {
  const auditLog = createLogger({ level: "error" });
  const json: Json = (res, status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(payload);
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void (async () => {
      if (await handleRunControlRoutes(req, req.method ?? "GET", url.pathname, url, { store, manager, cwd, auditLog }, res, json)) return;
      if (await handleRunReadRoutes(req.method ?? "GET", url.pathname, url, { store }, res, json)) return;
      res.writeHead(404);
      res.end();
    })().catch((error: unknown) => {
      res.writeHead(500);
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  return new Promise<{ base: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        base: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
