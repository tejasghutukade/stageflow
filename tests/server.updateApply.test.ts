import { afterEach, describe, expect, it, beforeEach } from "vitest";
import { resetTelemetryEnvSnapshotForTests, setTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import { resetHostWorkGateForTests } from "../src/runtime/hostWorkGate.js";
import { RecordingUpdateExecutor } from "../src/update/executor.js";
import type { UpdateDrain } from "../src/update/runManagerDrain.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { httpFixture } from "./fixtures/httpFixture.js";
import { npmPackumentBody, queueGitHubReleases, queueRegistryResponse } from "./helpers/updateRegistryFixture.js";
import { withIsolatedHome } from "./helpers/projectContext.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const DRIVE = "d".repeat(32);
const READ = "r".repeat(32);
const LATEST = "9.9.9";

const autoInstall: InstallDescriptor = {
  method: "npm-global",
  capability: { kind: "auto" },
  packageDir: "/sf-update-probe/stageflow",
  globalPrefix: "/sf-update-probe",
};

const notifyInstall: InstallDescriptor = {
  method: "unknown",
  capability: { kind: "notify", reason: "not_global_install" },
  packageDir: null,
  globalPrefix: null,
};

afterEach(() => {
  resetHostWorkGateForTests();
});

function installFixtureFetch(fixtureUrl: string): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) return fetch(`${fixtureUrl}/__github__`, init);
    if (url.startsWith(fixtureUrl)) return fetch(url, init);
    throw new Error(`unexpected fetch: ${url}`);
  };
}

async function closeServer(server: { close: (cb: (err?: Error | null) => void) => void }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}


// The update check is off in CI; pin the snapshot so these tests do not depend on the runner's CI variable.
beforeEach(() => setTelemetryEnvSnapshotForTests({}));
afterEach(() => resetTelemetryEnvSnapshotForTests());

describe("POST /api/update/apply", () => {
  it("covers auth, version mismatch, capability, preflight, a concurrent apply, and host_updating", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      const home = globalStageflowHome();
      const store = createRunStore({ rootDir: home, openerMode: "migrate" });
      process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
      let stages = 0;
      const drain: UpdateDrain = {
        pause() {},
        resume() {},
        activeStageCount: () => stages,
      };
      const executor = new RecordingUpdateExecutor();
      queueRegistryResponse(
        fixture,
        npmPackumentBody({
          latest: LATEST,
          versions: { [LATEST]: { engines: { node: ">=99" } }, [PACKAGE_VERSION]: { engines: { node: ">=20" } } },
        }),
      );
      queueGitHubReleases(fixture, []);
      const started = await startMcpServer({
        agent: scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("after") }]),
        cwd: home,
        rootDir: home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE, STAGEFLOW_READ_TOKEN: READ }),
        updateFetch: installFixtureFetch(fixture.url),
        updateProbe: () => autoInstall,
        updateSkipSchedule: true,
        updateExecutor: executor,
        updateDrain: drain,
        updateLaunch: { argv: ["node", "sf", "ui"], cwd: home, mode: "attached" },
      });
      const headers = { Authorization: `Bearer ${DRIVE}`, "content-type": "application/json" };
      try {
        const anon = await fetch(`${started.url}/api/update/apply`, { method: "POST", body: "{}" });
        expect(anon.status).toBe(401);

        const read = await fetch(`${started.url}/api/update/apply`, {
          method: "POST",
          headers: { Authorization: `Bearer ${READ}`, "content-type": "application/json" },
          body: JSON.stringify({ version: LATEST, confirm: LATEST }),
        });
        expect(read.status).toBe(403);
        expect(((await read.json()) as { code: string }).code).toBe("update_not_allowed");

        await fetch(`${started.url}/api/update/check`, { method: "POST", headers });

        const mismatch = await fetch(`${started.url}/api/update/apply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ version: "1.0.0", confirm: "1.0.0" }),
        });
        expect(mismatch.status).toBe(409);
        expect(((await mismatch.json()) as { code: string }).code).toBe("update_version_mismatch");

        const replay = await fetch(`${started.url}/api/update/apply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ version: LATEST, confirm: "1.0.0" }),
        });
        expect(replay.status).toBe(409);

        const preflight = await fetch(`${started.url}/api/update/apply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ version: LATEST, confirm: LATEST }),
        });
        expect(preflight.status).toBe(412);
        const blocked = (await preflight.json()) as { code: string; blockers: Array<{ code: string }> };
        expect(blocked.code).toBe("update_preflight_failed");
        expect(blocked.blockers.map((item) => item.code)).toContain("node_engine_unsupported");
      } finally {
        await closeServer(started.server);
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
        await store.close();
      }
    });
  });

  it("returns 403 when the install cannot update itself, and 409 while a drain is in progress", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      const home = globalStageflowHome();
      const store = createRunStore({ rootDir: home, openerMode: "migrate" });
      process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
      let stages = 1;
      const drain: UpdateDrain = { pause() {}, resume() {}, activeStageCount: () => stages };
      queueRegistryResponse(
        fixture,
        npmPackumentBody({
          latest: LATEST,
          versions: { [LATEST]: { engines: { node: ">=20" } }, [PACKAGE_VERSION]: {} },
        }),
      );
      queueGitHubReleases(fixture, []);
      const notify = await startMcpServer({
        agent: scriptedFakeAgent([]),
        cwd: home,
        rootDir: home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
        updateFetch: installFixtureFetch(fixture.url),
        updateProbe: () => notifyInstall,
        updateSkipSchedule: true,
        updateExecutor: new RecordingUpdateExecutor(),
        updateDrain: drain,
      });
      const headers = { Authorization: `Bearer ${DRIVE}`, "content-type": "application/json" };
      try {
        await fetch(`${notify.url}/api/update/check`, { method: "POST", headers });
        const refused = await fetch(`${notify.url}/api/update/apply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ version: LATEST, confirm: LATEST }),
        });
        expect(refused.status).toBe(403);
        expect(((await refused.json()) as { code: string }).code).toBe("update_not_allowed");
      } finally {
        await closeServer(notify.server);
      }

      const executor = new RecordingUpdateExecutor();
      const host = await startMcpServer({
        agent: scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("resumed") }]),
        cwd: home,
        rootDir: home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
        updateFetch: installFixtureFetch(fixture.url),
        updateProbe: () => autoInstall,
        updateSkipSchedule: true,
        updateExecutor: executor,
        updateDrain: drain,
        updateLaunch: { argv: ["sf", "ui"], cwd: home, mode: "attached" },
      });
      try {
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: LATEST,
            versions: { [LATEST]: { engines: { node: ">=20" } }, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);
        await fetch(`${host.url}/api/update/check`, { method: "POST", headers });
        const first = await fetch(`${host.url}/api/update/apply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ version: LATEST, confirm: LATEST }),
        });
        expect(first.status).toBe(202);
        const body = (await first.json()) as { step: string };
        expect(body.step).toBe("draining");

        const second = await fetch(`${host.url}/api/update/apply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ version: LATEST, confirm: LATEST }),
        });
        expect(second.status).toBe(409);
        expect(((await second.json()) as { code: string }).code).toBe("update_in_progress");

        const run = await host.manager!.startRun({
          owner: LOCAL_OWNER,
          task: { id: "t", goal: "g" },
          pipeline: {
            id: "p",
            stages: [{
              id: "s",
              system_prompt: "hi",
              model: "anthropic/claude-sonnet-4-5",
              io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } },
            }],
          },
        });
        expect(run.ok).toBe(false);
        if (!run.ok) expect(run.code).toBe("host_updating");

        for (const turnPath of ["/api/guide/threads/t1/messages", "/api/agent-author/chat", "/api/workshop/chat"]) {
          const turn = await fetch(`${host.url}${turnPath}`, { method: "POST", headers, body: "{}" });
          expect(turn.status).toBe(503);
          expect(((await turn.json()) as { code: string }).code).toBe("host_updating");
        }

        const status = await fetch(`${host.url}/api/update`, { headers: { Authorization: `Bearer ${DRIVE}` } });
        expect(((await status.json()) as { apply: { step: string } | null }).apply?.step).toBe("draining");

        const cancel = await fetch(`${host.url}/api/update/cancel`, { method: "POST", headers });
        expect(cancel.status).toBe(200);
        stages = 0;
        const resumed = await host.manager!.startRun({
          owner: LOCAL_OWNER,
          task: { id: "t", goal: "g" },
          pipeline: {
            id: "p",
            stages: [{
              id: "s",
              system_prompt: "hi",
              model: "anthropic/claude-sonnet-4-5",
              io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } },
            }],
          },
        });
        expect(resumed.ok).toBe(true);
        if (resumed.ok) await resumed.done;
        expect(executor.calls).toHaveLength(0);
      } finally {
        await closeServer(host.server);
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
        await store.close();
      }
    });
  });
});
