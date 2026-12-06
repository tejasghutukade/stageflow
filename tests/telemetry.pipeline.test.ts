import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runEffect } from "../src/effect/runEffect.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startUiServer } from "../src/server/http.js";
import {
  TELEMETRY_BATCH_SIZE,
  TELEMETRY_FLUSH_INTERVAL_MS,
  TELEMETRY_MAX_BATCH_EVENTS,
  TELEMETRY_MAX_QUEUE_EVENTS,
  TELEMETRY_RECENT_LIMIT,
  TELEMETRY_SHUTDOWN_TIMEOUT_MS,
  createTelemetryEmitter,
  getHostTelemetry,
} from "../src/telemetry/emitter.js";
import { MAX_BATCH_EVENTS } from "../infra/telemetry-relay/src/relay.js";
import { createTelemetryConsent } from "../src/telemetry/consent.js";
import { createFakeTelemetrySink } from "../src/telemetry/fakeSink.js";
import { TelemetrySinkService, telemetrySinkFromInstance } from "../src/telemetry/sinkEffect.js";
import { hostStartedProperties } from "../src/telemetry/hostFacts.js";
import {
  TELEMETRY_EVENT_NAMES,
  durationBucket,
  providerKind,
  stageCountBucket,
  telemetryRegistryListing,
  validateTelemetryEvent,
} from "../src/telemetry/registry.js";
import {
  readTelemetryEnvSnapshot,
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { closeServer } from "./helpers/closeServer.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const DRIVE = "d".repeat(32);
const servers: Array<{ close: (cb?: () => void) => void }> = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  );
  resetGlobalStageflowHomeForTests();
  resetTelemetryEnvSnapshotForTests();
});

beforeEach(() => {
  setTelemetryEnvSnapshotForTests({});
});

async function startHost(sink = createFakeTelemetrySink()) {
  const home = await mkdtemp(path.join(tmpdir(), "sf-telemetry-emit-"));
  dirs.push(home);
  bindStageflowHomeForTests(home);
  const started = await startUiServer({
    agent: scriptedFakeAgent([{ type: "throw", message: "stage failed" }]),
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
  return { home, base, call, server: started.server, manager: started.manager, sink };
}

const finishedRun = {
  status: "succeeded" as const,
  duration_bucket: "lt_1s" as const,
  stage_count_bucket: "1" as const,
  origin: "cli" as const,
};

describe("telemetry registry", () => {
  it("lists all seven events and rejects unlisted events, properties and free-form strings", async () => {
    const listing = telemetryRegistryListing();
    expect(listing.map((event) => event.name)).toEqual([...TELEMETRY_EVENT_NAMES]);
    for (const event of listing) {
      expect(event.description.length).toBeGreaterThan(0);
      for (const property of event.properties) {
        expect(property.description.length).toBeGreaterThan(0);
        expect(["number", "boolean", "enum", "duration_bucket"]).toContain(property.type);
        if (property.type === "enum" || property.type === "duration_bucket") {
          expect(property.values?.length).toBeGreaterThan(0);
        }
      }
    }

    const started = hostStartedProperties({
      version: PACKAGE_VERSION,
      platform: "linux",
      nodeVersion: "22.1.0",
      snapshot: { doNotTrack: undefined, stageflowTelemetry: undefined, ci: undefined },
      docker: false,
    });
    expect(validateTelemetryEvent("host_started", started).ok).toBe(true);
    expect(validateTelemetryEvent("provider_connected", { provider_kind: "anthropic" }).ok).toBe(true);
    expect(validateTelemetryEvent("provider_connected", { provider_kind: providerKind("custom-lab") }).ok).toBe(true);
    expect(validateTelemetryEvent("run_finished", finishedRun).ok).toBe(true);
    expect(validateTelemetryEvent("run_finished", { ...finishedRun, error_code: "internal_error" }).ok).toBe(true);
    expect(validateTelemetryEvent("agent_turn_finished", { status: "failed", error_code: "agent.model_timeout" }).ok).toBe(true);
    expect(validateTelemetryEvent("eval_run_finished", { status: "budget_stopped" }).ok).toBe(true);
    expect(validateTelemetryEvent("feature_used", { feature: "hitl_gate" }).ok).toBe(true);
    expect(validateTelemetryEvent("heartbeat", {}).ok).toBe(true);

    expect(validateTelemetryEvent("page_view", {}).ok).toBe(false);
    expect(validateTelemetryEvent("host_started", { ...started, hostname: "operator-laptop" }).ok).toBe(false);
    expect(validateTelemetryEvent("run_finished", { ...finishedRun, error_code: "the model said no" }).ok).toBe(false);
    expect(validateTelemetryEvent("feature_used", { feature: "custom feature" }).ok).toBe(false);
    expect(validateTelemetryEvent("heartbeat", { note: "hello" }).ok).toBe(false);

    expect(durationBucket(500)).toBe("lt_1s");
    expect(durationBucket(60_000)).toBe("1m_10m");
    expect(durationBucket(3_600_000)).toBe("gte_1h");
    expect(stageCountBucket(1)).toBe("1");
    expect(stageCountBucket(6)).toBe("6_20");
    expect(stageCountBucket(21)).toBe("gte_21");

    expect(durationBucket(0)).toBe("lt_1s");
    expect(durationBucket(999)).toBe("lt_1s");
    expect(durationBucket(1000)).toBe("1s_10s");
    expect(durationBucket(9999)).toBe("1s_10s");
    expect(durationBucket(10000)).toBe("10s_1m");
    expect(durationBucket(59999)).toBe("10s_1m");
    expect(durationBucket(60000)).toBe("1m_10m");
    expect(durationBucket(599999)).toBe("1m_10m");
    expect(durationBucket(600000)).toBe("10m_1h");
    expect(durationBucket(3599999)).toBe("10m_1h");
    expect(durationBucket(3600000)).toBe("gte_1h");
    expect(stageCountBucket(1)).toBe("1");
    expect(stageCountBucket(2)).toBe("2_5");
    expect(stageCountBucket(5)).toBe("2_5");
    expect(stageCountBucket(6)).toBe("6_20");
    expect(stageCountBucket(20)).toBe("6_20");
    expect(stageCountBucket(21)).toBe("gte_21");
    expect(providerKind("openai")).toBe("openai");
    expect(providerKind("secret-provider")).toBe("other");

    const sink = createFakeTelemetrySink();
    await expect(sink.send(
      [{ name: "host_started", properties: { hostname: "operator-laptop" } }],
      new AbortController().signal,
    )).rejects.toThrow(/rejected/);
    expect(sink.events).toEqual([]);

    await expect(runEffect(
      Effect.gen(function* () {
        const telemetry = yield* TelemetrySinkService;
        yield* telemetry.send([
          { name: "host_started", properties: { hostname: "operator-laptop" } },
        ]);
      }).pipe(Effect.provide(telemetrySinkFromInstance(sink))),
    )).rejects.toThrow(/rejected/);
    expect(sink.events).toEqual([]);

    await runEffect(
      Effect.gen(function* () {
        const telemetry = yield* TelemetrySinkService;
        yield* telemetry.send([{ name: "heartbeat", properties: {} }]);
      }).pipe(Effect.provide(telemetrySinkFromInstance(sink))),
    );
    expect(sink.batches).toHaveLength(1);
    expect(sink.events).toEqual([{ name: "heartbeat", properties: {} }]);

    sink.hang();
    await runEffect(
      Effect.gen(function* () {
        const telemetry = yield* TelemetrySinkService;
        const fiber = yield* Effect.forkChild(
          telemetry.send([{ name: "heartbeat", properties: {} }]),
        );
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(telemetrySinkFromInstance(sink))),
    );
    expect(sink.batches).toHaveLength(1);
    expect(sink.events).toEqual([{ name: "heartbeat", properties: {} }]);
  });
});

describe("telemetry emit pipeline", () => {
  it("sends nothing while consent is off, then host_started after a flush when consent is on", async () => {
    vi.useFakeTimers();
    const off = await startHost();
    await vi.advanceTimersByTimeAsync(TELEMETRY_FLUSH_INTERVAL_MS);
    expect(off.sink.events).toEqual([]);

    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    const on = await startHost();
    expect(on.sink.events).toEqual([]);
    await vi.advanceTimersByTimeAsync(TELEMETRY_FLUSH_INTERVAL_MS);
    expect(on.sink.events).toEqual([
      { name: "heartbeat", properties: {} },
      {
        name: "host_started",
        properties: hostStartedProperties(),
      },
    ]);
  });

  it("flushes at 20 events without waiting for the interval", async () => {
    vi.useFakeTimers();
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    const { sink } = await startHost();
    for (let index = 0; index < TELEMETRY_BATCH_SIZE - 1; index += 1) {
      getHostTelemetry().emit("run_finished", finishedRun);
    }
    expect(sink.events).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.events.map((event) => event.name)).toEqual([
      "heartbeat",
      "host_started",
      ...Array.from({ length: TELEMETRY_BATCH_SIZE - 1 }, () => "run_finished"),
    ]);
    expect(sink.batches).toHaveLength(1);
  });

  it("clears queued events when consent is turned off", async () => {
    const { call, sink } = await startHost();
    const enabled = await call("PUT", "/api/telemetry", { enabled: true });
    expect(enabled.status).toBe(200);
    getHostTelemetry().emit("feature_used", { feature: "browser" });
    getHostTelemetry().emit("feature_used", { feature: "mcp" });
    const queued = await call("GET", "/api/telemetry");
    expect(queued.body.recent).toEqual([
      expect.objectContaining({ name: "feature_used", state: "queued", properties: { feature: "browser" } }),
      expect.objectContaining({ name: "feature_used", state: "queued", properties: { feature: "mcp" } }),
    ]);
    const disabled = await call("PUT", "/api/telemetry", { enabled: false });
    expect(disabled.body).toMatchObject({ enabled: false });
    const cleared = await call("GET", "/api/telemetry");
    expect(cleared.body.recent).toEqual([]);
    await getHostTelemetry().flush();
    expect(sink.events).toEqual([]);
  });

  it("does not fail or delay host startup, shutdown or a run when the sink hangs or throws", async () => {
    vi.useFakeTimers();
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    const hanging = createFakeTelemetrySink();
    hanging.hang();
    const startedAt = process.hrtime.bigint();
    const host = await startHost(hanging);
    expect(Number(process.hrtime.bigint() - startedAt) / 1e6).toBeLessThan(2_000);
    const got = await host.call("GET", "/api/telemetry");
    expect(got.status).toBe(200);

    const closing = closeServer(host.server);
    servers.splice(servers.indexOf(host.server), 1);
    await vi.advanceTimersByTimeAsync(TELEMETRY_SHUTDOWN_TIMEOUT_MS);
    await closing;

    const failing = createFakeTelemetrySink();
    failing.fail(new Error("posthog down"));
    const again = await startHost(failing);
    await vi.advanceTimersByTimeAsync(TELEMETRY_FLUSH_INTERVAL_MS);
    const health = await again.call("GET", "/api/telemetry");
    expect(health.status).toBe(200);
    expect(failing.events).toEqual([]);
  });

  it("finishes a run while a telemetry send is still hanging", async () => {
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    const hanging = createFakeTelemetrySink();
    hanging.hang();
    const host = await startHost(hanging);
    for (let index = 0; index < TELEMETRY_BATCH_SIZE - 1; index += 1) {
      getHostTelemetry().emit("run_finished", finishedRun);
    }
    const runStarted = performance.now();
    const manager = host.manager;
    if (!manager) throw new Error("expected a run manager");
    const result = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: path.resolve("tests/fixtures/pipelines/single.pipeline.yaml"),
      task: path.resolve("tests/fixtures/tasks/sample.task.yaml"),
      projectRoot: host.home,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const outcome = await Promise.race([
        result.done.then(() => "done" as const),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2_500)),
      ]);
      expect(outcome).toBe("done");
    }
    expect(performance.now() - runStarted).toBeLessThan(2_500);
    expect(hanging.events).toEqual([]);
  });

  it("returns recent events and the registry listing", async () => {
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    const { call, sink } = await startHost();
    const before = await call("GET", "/api/telemetry");
    expect(before.body.registry).toEqual(telemetryRegistryListing());
    expect(before.body.recent).toEqual([
      expect.objectContaining({ name: "heartbeat", state: "queued", properties: {} }),
      expect.objectContaining({
        name: "host_started",
        state: "queued",
        properties: hostStartedProperties(),
      }),
    ]);
    await getHostTelemetry().flush();
    const after = await call("GET", "/api/telemetry");
    expect(after.body.recent).toEqual([
      expect.objectContaining({ name: "heartbeat", state: "sent", properties: {} }),
      expect.objectContaining({ name: "host_started", state: "sent" }),
    ]);
    expect(sink.events).toHaveLength(2);
    expect(after.body).toMatchObject({ enabled: true, locked: null });
  });

  it("drops invalid events outside tests and throws in tests", async () => {
    const logs: string[] = [];
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      strict: false,
      sink,
      consentState: () => ({ enabled: true, decision: null }),
      log: { debug(_event, msg) { logs.push(msg); } },
    });
    expect(() => emitter.emit("host_started", { version_major: 0, version_minor: 0, version_patch: 0, os: "linux", install_type: "npm", node_major: 22, path: "/secret" } as never)).not.toThrow();
    expect(sink.events).toEqual([]);
    expect(logs).toEqual(["telemetry event dropped"]);
    await emitter.flush();
    expect(sink.events).toEqual([]);

    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    await startHost();
    expect(() => getHostTelemetry().emit("feature_used", { feature: "not-a-feature" } as never)).toThrow(/unlisted_event|invalid_value/);
  });

  it("stays silent and keeps serving when telemetry.json is invalid or unreadable", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(sink);
    const enabled = await host.call("PUT", "/api/telemetry", { enabled: true });
    expect(enabled.status).toBe(200);
    const file = path.join(host.home, "telemetry.json");

    await writeFile(file, "{not json");
    getHostTelemetry().emit("feature_used", { feature: "browser" });
    await getHostTelemetry().flush();
    expect(sink.events).toEqual([]);
    const invalid = await host.call("GET", "/api/telemetry");
    expect(invalid.status).toBe(500);
    expect(invalid.body).toMatchObject({ code: "TELEMETRY_STORAGE_FAILED" });
    const invalidPut = await host.call("PUT", "/api/telemetry", { enabled: false });
    expect(invalidPut.status).toBe(500);
    expect(invalidPut.body).toMatchObject({ code: "TELEMETRY_STORAGE_FAILED" });
    expect((await fetch(`${host.base}/livez`)).status).toBe(200);

    await rm(file, { force: true });
    await mkdir(file);
    getHostTelemetry().emit("feature_used", { feature: "mcp" });
    await getHostTelemetry().flush();
    expect(sink.events).toEqual([]);
    const unreadable = await host.call("GET", "/api/telemetry");
    expect(unreadable.status).toBe(500);
    expect(unreadable.body).toMatchObject({ code: "TELEMETRY_STORAGE_FAILED" });
    const unreadablePut = await host.call("PUT", "/api/telemetry", { enabled: true });
    expect(unreadablePut.status).toBe(500);
    expect(unreadablePut.body).toMatchObject({ code: "TELEMETRY_STORAGE_FAILED" });
    expect((await fetch(`${host.base}/livez`)).status).toBe(200);
  });
});

function hostStarted(versionPatch: number) {
  return {
    version_major: 0,
    version_minor: 0,
    version_patch: versionPatch,
    os: "linux" as const,
    install_type: "npm" as const,
    node_major: 22,
  };
}

describe("telemetry queue consent and batching", () => {
  it("drops events queued before an outside opt-out and sends events queued after opt-in", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const home = await mkdtemp(path.join(tmpdir(), "sf-telemetry-consent-"));
    dirs.push(home);
    const consent = createTelemetryConsent({ homeDir: home, snapshot: readTelemetryEnvSnapshot() });
    consent.setEnabled(true);
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      sink,
      batchSize: 1_000,
      flushIntervalMs: 60_000,
      consentState: () => {
        const state = consent.getState();
        return {
          enabled: state.enabled,
          decision: state.forcedOn || state.decidedAt === null ? null : state.decidedAt,
        };
      },
    });
    expect(emitter.emit("feature_used", { feature: "artifact" })).toBe(true);
    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    consent.setEnabled(false);
    vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
    consent.setEnabled(true);
    expect(emitter.emit("feature_used", { feature: "mcp" })).toBe(true);
    await emitter.flush();
    expect(sink.events).toEqual([{ name: "feature_used", properties: { feature: "mcp" } }]);
    expect(emitter.recent().map((event) => event.properties.feature)).toEqual(["mcp"]);
    emitter.dispose();
  });

  it("clears the queue when emit reads consent as disabled", async () => {
    let enabled = true;
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      sink,
      batchSize: 1_000,
      consentState: () => ({ enabled, decision: enabled ? "on" : null }),
    });
    expect(emitter.emit("feature_used", { feature: "artifact" })).toBe(true);
    expect(emitter.recent()).toEqual([
      expect.objectContaining({ name: "feature_used", state: "queued", properties: { feature: "artifact" } }),
    ]);
    enabled = false;
    expect(emitter.emit("feature_used", { feature: "mcp" })).toBe(false);
    expect(emitter.recent()).toEqual([]);
    await emitter.flush();
    expect(sink.events).toEqual([]);
    emitter.dispose();
  });

  it("flushes a backlog in chunks of at most the relay batch limit", async () => {
    expect(TELEMETRY_MAX_BATCH_EVENTS).toBe(MAX_BATCH_EVENTS);
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      sink,
      batchSize: 1_000,
      consentState: () => ({ enabled: true, decision: "on" }),
    });
    for (let index = 0; index < 250; index += 1) {
      expect(emitter.emit("host_started", hostStarted(index))).toBe(true);
    }
    await emitter.flush();
    expect(sink.batches.map((batch) => batch.length)).toEqual([100, 100, 50]);
    expect(sink.events).toHaveLength(250);
    expect(sink.batches.every((batch) => batch.length <= TELEMETRY_MAX_BATCH_EVENTS)).toBe(true);
    emitter.dispose();
  });

  it("drops the oldest queued events when the queue cap is exceeded", async () => {
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      sink,
      batchSize: TELEMETRY_MAX_QUEUE_EVENTS + 1,
      consentState: () => ({ enabled: true, decision: "on" }),
    });
    for (let index = 0; index <= TELEMETRY_MAX_QUEUE_EVENTS; index += 1) {
      expect(emitter.emit("host_started", hostStarted(index))).toBe(true);
    }
    expect(emitter.recent()).toHaveLength(TELEMETRY_RECENT_LIMIT);
    expect(emitter.recent().some((event) => event.properties.version_patch === 0)).toBe(false);
    await emitter.flush();
    expect(sink.events).toHaveLength(TELEMETRY_MAX_QUEUE_EVENTS);
    expect(sink.events[0]?.properties.version_patch).toBe(1);
    expect(sink.events.at(-1)?.properties.version_patch).toBe(TELEMETRY_MAX_QUEUE_EVENTS);
    expect(sink.batches.every((batch) => batch.length <= TELEMETRY_MAX_BATCH_EVENTS)).toBe(true);
    emitter.dispose();
  });
});
