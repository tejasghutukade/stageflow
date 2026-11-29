import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { httpFixture } from "./fixtures/httpFixture.js";
import {
  MOCK_UPDATE_LATER,
  MOCK_UPDATE_LATEST,
  npmPackumentBody,
  queueGitHubReleases,
  queueRegistryResponse,
} from "./helpers/updateRegistryFixture.js";
import { withIsolatedHome } from "./helpers/projectContext.js";
import { setTelemetryEnvSnapshotForTests, resetTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import { SETTINGS_FILE_NAME } from "../src/runtime/settingsFile.js";

const DRIVE = "d".repeat(32);
const READ = "r".repeat(32);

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

describe("update HTTP routes", () => {
  it("GET cached status without inline fetch; POST checks registry; rejects read token", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        const tokens = loadControlTokens({
          STAGEFLOW_CONTROL_TOKEN: DRIVE,
          STAGEFLOW_READ_TOKEN: READ,
        });
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: "9.9.9",
            versions: { "9.9.9": { engines: { node: ">=20" } }, [PACKAGE_VERSION]: { engines: { node: ">=20" } } },
          }),
        );
        queueGitHubReleases(fixture, [{ tag_name: "v9.9.9", body: "<b>Hi</b>", published_at: "2026-01-01T00:00:00Z" }]);

        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: tokens,
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => npmGlobal,
          updateSkipSchedule: true,
        });
        try {
          const getRes = await fetch(`${started.url}/api/update`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          expect(getRes.status).toBe(200);
          const before = (await getRes.json()) as { available: boolean; latest: string | null };
          expect(before.available).toBe(false);
          expect(before.latest).toBeNull();
          expect(fixture.requests).toHaveLength(0);

          const readRes = await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${READ}` },
          });
          expect(readRes.status).toBe(403);

          const checkRes = await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          expect(checkRes.status).toBe(200);
          const after = (await checkRes.json()) as {
            available: boolean;
            latest: string;
            kind: string;
            releases: Array<{ notes: string }>;
          };
          expect(after.available).toBe(true);
          expect(after.latest).toBe("9.9.9");
          expect(after.kind).toBe("major");
          expect(after.releases[0]?.notes).toBe("Hi");
        } finally {
          await closeServer(started.server);
        }
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });

  it("honours disabled checks without fetching", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        mkdirSync(home, { recursive: true });
        writeFileSync(
          path.join(home, SETTINGS_FILE_NAME),
          `${JSON.stringify({ updateCheckEnabled: false })}\n`,
        );
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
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
          const res = await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await res.json()) as { checksEnabled: boolean; checksDisabledReason: string };
          expect(body.checksEnabled).toBe(false);
          expect(body.checksDisabledReason).toBe("setting");
          expect(fixture.requests).toHaveLength(0);
        } finally {
          await closeServer(started.server);
        }
      } finally {
        await fixture.close();
      }
    });
  });

  it("marks node engine unsupported when registry requires a newer Node", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: "9.0.0",
            versions: { "9.0.0": { engines: { node: ">=99" } }, [PACKAGE_VERSION]: {} },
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
          controlTokens: loadControlTokens({
            STAGEFLOW_CONTROL_TOKEN: DRIVE,
          }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => npmGlobal,
          updateSkipSchedule: true,
        });
        try {
          const res = await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await res.json()) as {
            available: boolean;
            nodeOk: boolean;
            nodeUnsupportedReason: string | null;
          };
          expect(body.available).toBe(true);
          expect(body.nodeOk).toBe(false);
          expect(body.nodeUnsupportedReason).toBe("node_engine_unsupported");
        } finally {
          await closeServer(started.server);
        }
      } finally {
        await fixture.close();
      }
    });
  });

  it("disables checks for CI, managed and source", async () => {
    resetTelemetryEnvSnapshotForTests();
  setTelemetryEnvSnapshotForTests({ ci: "true" });
    const serviceChecks = async (probe: () => InstallDescriptor, reason: string) => {
      await withIsolatedHome(async () => {
        const fixture = await httpFixture();
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: probe,
          updateSkipSchedule: true,
        });
        try {
          const res = await fetch(`${started.url}/api/update`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await res.json()) as { checksEnabled: boolean; checksDisabledReason: string };
          expect(body.checksEnabled).toBe(false);
          expect(body.checksDisabledReason).toBe(reason);
        } finally {
          await closeServer(started.server);
          await fixture.close();
        }
      });
    };

    await serviceChecks(() => npmGlobal, "ci");
    setTelemetryEnvSnapshotForTests({});
    await serviceChecks(
      () => ({ method: "managed", capability: { kind: "notify", reason: "managed_console" }, packageDir: null, globalPrefix: null }),
      "managed",
    );
    await serviceChecks(
      () => ({
        method: "source",
        capability: { kind: "command", reason: "source_checkout", commands: [] },
        packageDir: "/src",
        globalPrefix: null,
      }),
      "source",
    );
    setTelemetryEnvSnapshotForTests({});
  });

  it("reuses cache across restart without network", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      let now = 1_700_000_000_000;
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: MOCK_UPDATE_LATEST,
            versions: { [MOCK_UPDATE_LATEST]: {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);

        const startOnce = async () =>
          startMcpServer({
            agent: scriptedFakeAgent([]),
            cwd: home,
            rootDir: home,
            store,
            port: 0,
            mcpStateless: true,
            controlTokens: loadControlTokens({
              STAGEFLOW_CONTROL_TOKEN: DRIVE,
            }),
            updateFetch: installFixtureFetch(fixture.url),
            updateProbe: () => npmGlobal,
            updateSkipSchedule: true,
            updateNow: () => now,
          });

        const first = await startOnce();
        try {
          const checkRes = await fetch(`${first.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const firstBody = (await checkRes.json()) as { latest: string | null };
          expect(firstBody.latest).toBe(MOCK_UPDATE_LATEST);
        } finally {
          await closeServer(first.server);
        }

        const requestsAfterFirst = fixture.requests.length;
        now += 60_000;
        const second = await startOnce();
        try {
          const getRes = await fetch(`${second.url}/api/update`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await getRes.json()) as { latest: string | null };
          expect(body.latest).toBe(MOCK_UPDATE_LATEST);
          expect(fixture.requests.length).toBe(requestsAfterFirst);
        } finally {
          await closeServer(second.server);
        }

        now += 13 * 60 * 60 * 1000;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: MOCK_UPDATE_LATER,
            versions: { [MOCK_UPDATE_LATER]: {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);
        const third = await startOnce();
        try {
          const checkRes = await fetch(`${third.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await checkRes.json()) as { latest: string };
          expect(body.latest).toBe(MOCK_UPDATE_LATER);
        } finally {
          await closeServer(third.server);
        }
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });

  it("skips and unskips the latest version, persists across restart", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: MOCK_UPDATE_LATEST,
            versions: { [MOCK_UPDATE_LATEST]: {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueGitHubReleases(fixture, []);

        const startOnce = async () =>
          startMcpServer({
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

        const first = await startOnce();
        try {
          await fetch(`${first.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const skipRes = await fetch(`${first.url}/api/update/skip`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          expect(skipRes.status).toBe(200);
          const skipped = (await skipRes.json()) as { skipped: boolean; available: boolean };
          expect(skipped.skipped).toBe(true);
          expect(skipped.available).toBe(true);

          const getRes = await fetch(`${first.url}/api/update`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          expect(((await getRes.json()) as { skipped: boolean }).skipped).toBe(true);
        } finally {
          await closeServer(first.server);
        }

        const second = await startOnce();
        try {
          const res = await fetch(`${second.url}/api/update`, {
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await res.json()) as { skipped: boolean; latest: string };
          expect(body.skipped).toBe(true);
          expect(body.latest).toBe(MOCK_UPDATE_LATEST);

          const unskipRes = await fetch(`${second.url}/api/update/skip`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          expect(unskipRes.status).toBe(200);
          expect(((await unskipRes.json()) as { skipped: boolean }).skipped).toBe(false);
        } finally {
          await closeServer(second.server);
        }

        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: MOCK_UPDATE_LATER,
            versions: {
              [MOCK_UPDATE_LATER]: {},
              [MOCK_UPDATE_LATEST]: {},
              [PACKAGE_VERSION]: {},
            },
          }),
        );
        queueGitHubReleases(fixture, []);
        const fourth = await startOnce();
        try {
          const checkRes = await fetch(`${fourth.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await checkRes.json()) as { skipped: boolean; latest: string };
          expect(body.latest).toBe(MOCK_UPDATE_LATER);
          expect(body.skipped).toBe(false);
        } finally {
          await closeServer(fourth.server);
        }
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });

  it("PUT /api/update/settings toggles updateCheckEnabled", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({ latest: "9.9.9", versions: { "9.9.9": {}, [PACKAGE_VERSION]: {} } }),
        );
        queueGitHubReleases(fixture, []);
        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE, STAGEFLOW_READ_TOKEN: READ }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => npmGlobal,
          updateSkipSchedule: true,
        });
        const headers = { Authorization: `Bearer ${DRIVE}`, "content-type": "application/json" };
        try {
          const offRes = await fetch(`${started.url}/api/update/settings`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ checksEnabled: false }),
          });
          expect(offRes.status).toBe(200);
          expect(((await offRes.json()) as { checksEnabled: boolean }).checksEnabled).toBe(false);

          const onRes = await fetch(`${started.url}/api/update/settings`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ checksEnabled: true }),
          });
          expect(onRes.status).toBe(200);
          expect(((await onRes.json()) as { checksEnabled: boolean }).checksEnabled).toBe(true);

          const bad = await fetch(`${started.url}/api/update/settings`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ checksEnabled: "no" }),
          });
          expect(bad.status).toBe(400);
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