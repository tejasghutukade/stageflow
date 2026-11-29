import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startUiServer } from "../src/server/http.js";
import { createTelemetryConsent } from "../src/telemetry/consent.js";
import { TELEMETRY_SEND_TIMEOUT_MS, createTelemetryEmitter, getHostTelemetry } from "../src/telemetry/emitter.js";
import { hostStartedProperties } from "../src/telemetry/hostFacts.js";
import {
  createPostHogTelemetrySink,
  STAGEFLOW_TELEMETRY_ENDPOINT_ENV,
  STAGEFLOW_TELEMETRY_KEY_ENV,
  TELEMETRY_DESTINATION,
} from "../src/telemetry/posthogSink.js";
import {
  readTelemetryEnvSnapshot,
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { closeServer } from "./helpers/closeServer.js";
import { startPosthogBatchFixture } from "./helpers/posthogBatchFixture.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const DRIVE = "d".repeat(32);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const fixtures: Array<Awaited<ReturnType<typeof startPosthogBatchFixture>>> = [];
const servers: Array<{ close: (cb?: () => void) => void }> = [];
const dirs: string[] = [];

const ORIGINAL_ENDPOINT = process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV];
const ORIGINAL_KEY = process.env[STAGEFLOW_TELEMETRY_KEY_ENV];

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  restoreEnv(STAGEFLOW_TELEMETRY_ENDPOINT_ENV, ORIGINAL_ENDPOINT);
  restoreEnv(STAGEFLOW_TELEMETRY_KEY_ENV, ORIGINAL_KEY);
  resetGlobalStageflowHomeForTests();
  resetTelemetryEnvSnapshotForTests();
});

beforeEach(() => {
  setTelemetryEnvSnapshotForTests({});
});

async function startHostWithDefaultSink() {
  const home = await mkdtemp(path.join(tmpdir(), "sf-posthog-host-"));
  dirs.push(home);
  bindStageflowHomeForTests(home);
  const started = await startUiServer({
    agent: scriptedFakeAgent([]),
    cwd: home,
    rootDir: home,
    store: createRunStore({ rootDir: home }),
    port: 0,
    uiDistDir: path.join(home, "missing-ui"),
    controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
  });
  servers.push(started.server);
  const address = started.server.address();
  if (!address || typeof address === "string") throw new Error("expected a port");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${DRIVE}`, "Content-Type": "application/json" };
  const call = async (method: string, urlPath: string, body?: unknown) => {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    };
  };
  return { home, call, server: started.server };
}

describe("posthog telemetry sink", () => {
  it("defaults to the Stageflow relay, not PostHog directly", () => {
    expect(new URL(TELEMETRY_DESTINATION.endpoint).hostname).toBe("telemetry.stage-flow.dev");
  });

  it("blocks the real relay and PostHog hosts from tests", async () => {
    for (const url of [TELEMETRY_DESTINATION.endpoint, "https://eu.i.posthog.com/batch/"]) {
      await expect(fetch(url, { method: "POST" })).rejects.toMatchObject({
        message: expect.stringContaining("Stageflow blocked network access to"),
      });
    }
    const take = (globalThis as { __takeBlockedTelemetryAttempts?: () => string[] }).__takeBlockedTelemetryAttempts;
    expect(take?.()).toEqual(["telemetry.stage-flow.dev", "eu.i.posthog.com"]);
  });

  it("posts one batch with install id, registry properties and ip discard flags", async () => {
    const fixture = await startPosthogBatchFixture();
    fixtures.push(fixture);
    const home = await mkdtemp(path.join(tmpdir(), "sf-posthog-sink-"));
    dirs.push(home);
    const consent = createTelemetryConsent({ homeDir: home, snapshot: readTelemetryEnvSnapshot() });
    consent.setEnabled(true);
    const installId = consent.getState().installId;
    expect(installId).toMatch(UUID);

    process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV] = fixture.url;
    process.env[STAGEFLOW_TELEMETRY_KEY_ENV] = "phc_test_fixture_key";

    const sink = createPostHogTelemetrySink({
      getInstallId: () => consent.getState().installId,
    });
    const started = hostStartedProperties();
    await sink.send([{ name: "host_started", properties: started }], new AbortController().signal);

    expect(fixture.bodies).toHaveLength(1);
    const body = fixture.bodies[0]!;
    expect(body.api_key).toBe("phc_test_fixture_key");
    expect(body.batch).toHaveLength(1);
    expect(body.batch[0]).toMatchObject({
      event: "host_started",
      distinct_id: installId,
      properties: {
        ...started,
        $ip: null,
        $process_person_profile: false,
      },
    });
    expect(body.batch[0]!.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("honours STAGEFLOW_TELEMETRY_ENDPOINT override", async () => {
    const fixture = await startPosthogBatchFixture();
    fixtures.push(fixture);
    const home = await mkdtemp(path.join(tmpdir(), "sf-posthog-endpoint-"));
    dirs.push(home);
    const consent = createTelemetryConsent({ homeDir: home, snapshot: readTelemetryEnvSnapshot() });
    process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV] = fixture.url;
    process.env[STAGEFLOW_TELEMETRY_KEY_ENV] = "phc_redirect_key";
    const sink = createPostHogTelemetrySink({ getInstallId: () => consent.getState().installId });
    await sink.send([{ name: "heartbeat", properties: {} }], new AbortController().signal);
    expect(fixture.bodies).toHaveLength(1);
  });

  it("abandons a hanging endpoint after 3 seconds without affecting the Host", async () => {
    const fixture = await startPosthogBatchFixture();
    fixture.setHang(true);
    fixtures.push(fixture);
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV] = fixture.url;
    process.env[STAGEFLOW_TELEMETRY_KEY_ENV] = "phc_hanging_key";

    const host = await startHostWithDefaultSink();
    const health = await host.call("GET", "/api/telemetry");
    expect(health.status).toBe(200);

    const started = performance.now();
    await getHostTelemetry().flush();
    expect(performance.now() - started).toBeLessThan(TELEMETRY_SEND_TIMEOUT_MS + 1_500);

    fixture.setHang(false);
    expect(fixture.bodies).toHaveLength(0);
    const after = await host.call("GET", "/api/telemetry");
    expect(after.status).toBe(200);
  });

  it("sends nothing while consent is off even with a live key and fixture endpoint", async () => {
    const fixture = await startPosthogBatchFixture();
    fixtures.push(fixture);
    process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV] = fixture.url;
    process.env[STAGEFLOW_TELEMETRY_KEY_ENV] = "phc_live_key";

    const { call } = await startHostWithDefaultSink();
    await getHostTelemetry().flush();
    expect(fixture.bodies).toEqual([]);
    const got = await call("GET", "/api/telemetry");
    expect(got.body).toMatchObject({ enabled: false });
  });

  it("omits api_key when STAGEFLOW_TELEMETRY_KEY is set without a custom endpoint", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    });
    try {
      delete process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV];
      process.env[STAGEFLOW_TELEMETRY_KEY_ENV] = "phc_key_without_endpoint";
      const sink = createPostHogTelemetrySink({ getInstallId: () => "install-1" });
      await sink.send([{ name: "heartbeat", properties: {} }], new AbortController().signal);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty("api_key");
      expect(Array.isArray(bodies[0]?.batch)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends no api key when none is configured, so no key ships with Stageflow", async () => {
    delete process.env[STAGEFLOW_TELEMETRY_KEY_ENV];
    const fixture = await startPosthogBatchFixture();
    fixtures.push(fixture);
    process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV] = fixture.url;

    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    await startHostWithDefaultSink();
    await getHostTelemetry().flush();
    expect(fixture.bodies).toHaveLength(1);
    expect(fixture.bodies[0]).not.toHaveProperty("api_key");
    expect(fixture.bodies[0]!.batch.map((event) => event.event)).toContain("host_started");
  });

  it("drops a failed send without retrying", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-posthog-fail-"));
    dirs.push(home);
    const consent = createTelemetryConsent({ homeDir: home, snapshot: readTelemetryEnvSnapshot() });
    process.env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV] = "http://127.0.0.1:1/batch/";
    process.env[STAGEFLOW_TELEMETRY_KEY_ENV] = "phc_fail_key";
    const sink = createPostHogTelemetrySink({ getInstallId: () => consent.getState().installId });
    const emitter = createTelemetryEmitter({
      sink,
      consentState: () => ({ enabled: true, decision: null }),
      sendTimeoutMs: TELEMETRY_SEND_TIMEOUT_MS,
    });
    emitter.emit("heartbeat", {});
    await emitter.flush();
    expect(emitter.recent()).toEqual([]);
  });
});