import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { resetTelemetryEnvSnapshotForTests, setTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { httpFixture } from "./fixtures/httpFixture.js";
import {
  npmPackumentBody,
  queueGitHubReleases,
  queueRegistryResponse,
} from "./helpers/updateRegistryFixture.js";
import { withIsolatedHome } from "./helpers/projectContext.js";
import { waitFor } from "./helpers/waitFor.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const DRIVE = "d".repeat(32);
const mockWorker = fileURLToPath(
  new URL("./fixtures/mockStageWorker.mjs", import.meta.url),
);

const npmGlobal: InstallDescriptor = {
  method: "npm-global",
  capability: { kind: "auto" },
  packageDir: "/usr/local/lib/node_modules/stageflow",
  globalPrefix: "/usr/local",
};

async function closeServer(server: {
  close: (cb: (err?: Error | null) => void) => void;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function installFixtureFetch(fixtureUrl: string): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return fetch(`${fixtureUrl}/__github__`, init);
    }
    if (url.startsWith(fixtureUrl)) {
      return fetch(url, init);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}


// The update check is off in CI; pin the snapshot so these tests do not depend on the runner's CI variable.
beforeEach(() => setTelemetryEnvSnapshotForTests({}));
afterEach(() => resetTelemetryEnvSnapshotForTests());

describe("GET /api/update/preflight", () => {
  it("returns version mismatch when the query version is not cached latest", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: "9.1.0",
            versions: { "9.1.0": {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);

        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => npmGlobal,
          updateSkipSchedule: true,
        });
        try {
          await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const res = await fetch(`${started.url}/api/update/preflight?version=9.0.0`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          expect(res.status).toBe(409);
          expect(await res.json()).toEqual({ code: "update_version_mismatch" });
        } finally {
          await closeServer(started.server);
        }
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });

  it("reports an active stage as a blocker", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: "9.2.0",
            versions: { "9.2.0": {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);

        const launcher = new StageProcessLauncher({
          cliEntry: mockWorker,
          env: { MOCK_DELAY: "120000" },
        });

        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => npmGlobal,
          updateSkipSchedule: true,
          stageProcessLauncher: launcher,
        });
        try {
          const run = await store.createRun({
            owner: LOCAL_OWNER,
            pipelineId: "p",
            taskYaml: "id: t\ngoal: g\n",
            taskId: "t",
            pipelineDag: linearCompatDagSnapshot(["s1"]),
          });
          await store.createStageExecution(LOCAL_OWNER, run.runId, "s1");
          void launcher.launch({ runId: run.runId, stageId: "s1", rootDir: home, owner: LOCAL_OWNER });
          await waitFor(() => launcher.activeCount() === 1, { timeout: 3_000 });
          await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const first = await fetch(`${started.url}/api/update/preflight?version=9.2.0`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await first.json()) as {
            ok: boolean;
            blockers: Array<{ code: string }>;
          };
          expect(first.status).toBe(200);
          expect(body.ok).toBe(false);
          expect(body.blockers.some((b) => b.code === "update_active_stages")).toBe(true);

          const second = await fetch(`${started.url}/api/update/preflight?version=9.2.0`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const again = (await second.json()) as typeof body;
          expect(again.ok).toBe(body.ok);
          expect(again.blockers).toEqual(body.blockers);
          expect(again.warnings).toEqual(body.warnings);
        } finally {
          await closeServer(started.server);
        }
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });

  it("warns on runs waiting at HITL gates", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        const created = await store.createRun({
          owner: LOCAL_OWNER,
          pipelineId: "p",
          taskYaml: "id: t\ngoal: g\n",
          taskId: "t",
          pipelineDag: linearCompatDagSnapshot(["gate"]),
        });
        await store.appendStageEvent(LOCAL_OWNER, created.runId, "gate", { event: "started" });
        await store.appendStageEvent(LOCAL_OWNER, created.runId, "gate", {
          event: "waiting_for_input",
        });
        await store.updateRunStatus(LOCAL_OWNER, created.runId, "waiting_for_input", {
          waiting_stage_id: "gate",
          waiting_kind: "free_text",
        });

        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: "9.3.0",
            versions: { "9.3.0": {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);

        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => npmGlobal,
          updateSkipSchedule: true,
        });
        try {
          await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const res = await fetch(`${started.url}/api/update/preflight?version=9.3.0`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await res.json()) as {
            ok: boolean;
            warnings: Array<{ code: string; count?: number }>;
          };
          expect(res.status).toBe(200);
          expect(body.ok).toBe(true);
          expect(body.warnings.some((w) => w.code === "update_hitl_gates_waiting")).toBe(true);
        } finally {
          await closeServer(started.server);
        }
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });
});