import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startUiServer } from "../src/server/http.js";
import { createTelemetryConsent } from "../src/telemetry/consent.js";
import {
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { emitTelemetryEvent, getTelemetryEmitter } from "../src/telemetry/emitter.js";
import { telemetryHostProperties } from "../src/telemetry/host.js";
import { createFakeTelemetrySink, type FakeTelemetrySink } from "../src/telemetry/sink.js";
import { closeServer } from "./helpers/closeServer.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const DRIVE = "d".repeat(32);

const servers: Array<{ close: (cb?: () => void) => void }> = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  resetGlobalStageflowHomeForTests();
  resetTelemetryEnvSnapshotForTests();
});

beforeEach(() => {
  setTelemetryEnvSnapshotForTests({});
});

async function startHost(options: { sink?: FakeTelemetrySink; enabled?: boolean } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "sf-telemetry-events-"));
  dirs.push(home);
  bindStageflowHomeForTests(home);
  if (options.enabled) {
    createTelemetryConsent({ homeDir: home, snapshot: {} }).setEnabled(true);
  }
  const sink = options.sink ?? createFakeTelemetrySink();
  const started = await startUiServer({
    agent: scriptedFakeAgent([]),
    cwd: home,
    rootDir: home,
    store: createRunStore({ rootDir: home }),
    port: 0,
    uiDistDir: path.join(home, "missing-ui"),
    controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
    telemetrySink: sink,
  });
  servers.push(started.server);
  const address = started.server.address();
  if (!address || typeof address === "string") throw new Error("expected a port");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${DRIVE}`, "Content-Type": "application/json" };
  const call = async (method: string, urlPath: string, body?: unknown, auth = true) => {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: auth ? headers : { "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    };
  };
  return { home, call, sink, shutdown: started.shutdown, server: started.server };
}

describe("telemetry events API", () => {
  it("returns the registry and an empty event list when consent is off", async () => {
    const { call, sink, shutdown, server } = await startHost();
    const registry = await call("GET", "/api/telemetry/registry");
    expect(registry.status).toBe(200);
    const events = registry.body.events as Array<{ name: string; description: string; properties: unknown[] }>;
    expect(events.map((event) => event.name)).toContain("host_started");
    expect(events.every((event) => event.description.length > 0 && event.properties.length > 0)).toBe(true);
    const listed = await call("GET", "/api/telemetry/events");
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ events: [] });
    const missing = await call("GET", "/api/telemetry/events", undefined, false);
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ error: "Unauthorized" });
    const index = servers.indexOf(server);
    if (index >= 0) servers.splice(index, 1);
    await shutdown.beginDrain();
    expect(sink.batches).toEqual([]);
  });

  it("emits host_started once consent is on and flushes it on shutdown", async () => {
    const sink = createFakeTelemetrySink();
    const { call, shutdown, server } = await startHost({ sink, enabled: true });
    const listed = await call("GET", "/api/telemetry/events");
    expect(listed.status).toBe(200);
    const events = listed.body.events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "host_started",
      status: "queued",
      properties: {
        ...telemetryHostProperties(),
        app_version: PACKAGE_VERSION,
      },
    });
    expect(typeof (events[0]?.at)).toBe("string");
    const state = await call("GET", "/api/telemetry");
    const index = servers.indexOf(server);
    if (index >= 0) servers.splice(index, 1);
    await shutdown.beginDrain();
    expect(sink.batches).toHaveLength(1);
    expect(sink.batches[0]).toMatchObject({
      installId: state.body.installId,
      events: [
        {
          name: "host_started",
          properties: telemetryHostProperties(),
        },
      ],
    });
    expect(sink.batches[0]?.events[0]?.timestamp).toBe(events[0]?.at);
  });

  it("sends nothing when consent is locked off", async () => {
    setTelemetryEnvSnapshotForTests({ ci: "true" });
    const ci = await startHost({ enabled: true });
    await getTelemetryEmitter()!.flush();
    expect(ci.sink.batches).toEqual([]);
    const ciState = await ci.call("GET", "/api/telemetry");
    expect(ciState.body).toMatchObject({ enabled: false, locked: "ci" });

    setTelemetryEnvSnapshotForTests({ doNotTrack: "1" });
    const env = await startHost({ enabled: true });
    await getTelemetryEmitter()!.flush();
    expect(env.sink.batches).toEqual([]);
    const envState = await env.call("GET", "/api/telemetry");
    expect(envState.body).toMatchObject({ enabled: false, locked: "env" });
  });

  it("clears the event list when telemetry is turned off and caps it at 50", async () => {
    const { call, sink } = await startHost();
    const enabled = await call("PUT", "/api/telemetry", { enabled: true });
    expect(enabled.status).toBe(200);
    const features = ["hitl_gate", "channel", "browser", "mcp", "function", "artifact"] as const;
    for (let i = 0; i < 60; i += 1) {
      emitTelemetryEvent("feature_used", { feature: features[i % features.length]! });
    }
    await getTelemetryEmitter()!.settled();
    const sent = sink.batches.reduce((count, batch) => count + batch.events.length, 0);
    expect(sent).toBe(60);
    const listed = await call("GET", "/api/telemetry/events");
    const events = listed.body.events as Array<{ properties: { feature: string }; status: string }>;
    expect(events).toHaveLength(50);
    expect(events[0]?.properties.feature).toBe(features[59 % features.length]);
    expect(events[0]?.status).toBe("sent");
    const off = await call("PUT", "/api/telemetry", { enabled: false });
    expect(off.body).toMatchObject({ enabled: false });
    const cleared = await call("GET", "/api/telemetry/events");
    expect(cleared.body).toEqual({ events: [] });
    const before = sink.batches.length;
    await getTelemetryEmitter()!.flush();
    expect(sink.batches).toHaveLength(before);
  });

  it("drops events that carry a secret or a path", async () => {
    const { call, sink } = await startHost({ enabled: true });
    emitTelemetryEvent("run_finished", {
      status: "failed",
      duration_bucket: "lt_10s",
      stage_count_bucket: "1",
      origin: "cli",
      error_code: "sk-abcdefghijklmnopqrstuvwxyz",
    });
    getTelemetryEmitter()!.emitTelemetryEvent("run_finished", {
      status: "failed",
      duration_bucket: "lt_10s",
      stage_count_bucket: "1",
      origin: "ui",
      error_code: "/Users/me/project",
    });
    await getTelemetryEmitter()!.flush();
    const names = sink.batches.flatMap((batch) => batch.events.map((event) => event.name));
    expect(names).not.toContain("run_finished");
    const listed = await call("GET", "/api/telemetry/events");
    const events = listed.body.events as Array<{ name: string }>;
    expect(events.map((event) => event.name)).toEqual(["host_started"]);
  });

  it("flushes twenty queued events without waiting for shutdown", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost({ sink });
    await host.call("PUT", "/api/telemetry", { enabled: true });
    for (let i = 0; i < 20; i += 1) {
      emitTelemetryEvent("feature_used", { feature: "mcp" });
    }
    await getTelemetryEmitter()!.settled();
    expect(sink.batches).toHaveLength(1);
    expect(sink.batches[0]?.events).toHaveLength(20);
    expect(sink.batches[0]?.events.every((event) => event.name === "feature_used")).toBe(true);
  });
});
