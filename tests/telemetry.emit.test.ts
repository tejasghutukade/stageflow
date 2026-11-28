import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelemetryConsent, type TelemetryConsentService } from "../src/telemetry/consent.js";
import {
  createTelemetryEmitter,
  type TelemetryEmitter,
} from "../src/telemetry/emitter.js";
import {
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { createFakeTelemetrySink } from "../src/telemetry/sink.js";

const emitters: TelemetryEmitter[] = [];
const dirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  setTelemetryEnvSnapshotForTests({});
});

afterEach(async () => {
  const pending = emitters.splice(0).map((emitter) => emitter.shutdown());
  await vi.advanceTimersByTimeAsync(5_000);
  await Promise.all(pending);
  vi.useRealTimers();
  resetTelemetryEnvSnapshotForTests();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(snapshot: { doNotTrack?: string; stageflowTelemetry?: string; ci?: string } = {}) {
  setTelemetryEnvSnapshotForTests(snapshot);
  const home = await mkdtemp(path.join(tmpdir(), "sf-telemetry-emit-"));
  dirs.push(home);
  const consent = createTelemetryConsent({ homeDir: home, snapshot });
  const sink = createFakeTelemetrySink();
  const emitter = createTelemetryEmitter({ consent, sink, strict: false });
  emitters.push(emitter);
  return { home, consent, sink, emitter };
}

async function enable(consent: TelemetryConsentService): Promise<void> {
  consent.setEnabled(true);
}

describe("telemetry emit pipeline", () => {
  it("sends nothing when consent is off, locked by env, or locked by CI", async () => {
    const off = await setup();
    off.emitter.emitTelemetryEvent("feature_used", { feature: "mcp" });
    await off.emitter.flush();
    expect(off.sink.batches).toEqual([]);

    const envLocked = await setup({ doNotTrack: "1" });
    envLocked.emitter.emitTelemetryEvent("feature_used", { feature: "browser" });
    await envLocked.emitter.flush();
    expect(envLocked.sink.batches).toEqual([]);

    const ciLocked = await setup({ ci: "true" });
    ciLocked.emitter.emitTelemetryEvent("feature_used", { feature: "channel" });
    await ciLocked.emitter.flush();
    expect(ciLocked.sink.batches).toEqual([]);
  });

  it("flushes 20 events immediately and the rest on the 60s interval", async () => {
    const { consent, sink, emitter } = await setup();
    await enable(consent);
    for (let i = 0; i < 19; i += 1) {
      emitter.emitTelemetryEvent("feature_used", { feature: "mcp" });
    }
    await emitter.settled();
    expect(sink.batches).toEqual([]);
    emitter.emitTelemetryEvent("feature_used", { feature: "function" });
    await emitter.settled();
    expect(sink.batches).toHaveLength(1);
    expect(sink.batches[0]?.events).toHaveLength(20);
    expect(sink.batches[0]?.installId).toBe(consent.getState().installId);
    expect(sink.batches[0]?.events[0]).toMatchObject({
      name: "feature_used",
      properties: { feature: "mcp" },
    });
    expect(sink.batches[0]?.events[0]?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    emitter.emitTelemetryEvent("feature_used", { feature: "artifact" });
    await vi.advanceTimersByTimeAsync(59_999);
    await emitter.settled();
    expect(sink.batches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await emitter.settled();
    expect(sink.batches).toHaveLength(2);
    expect(sink.batches[1]?.events).toEqual([
      expect.objectContaining({ name: "feature_used", properties: { feature: "artifact" } }),
    ]);
  });

  it("clears queued events when telemetry is turned off", async () => {
    const { consent, sink, emitter } = await setup();
    await enable(consent);
    emitter.emitTelemetryEvent("feature_used", { feature: "hitl_gate" });
    emitter.emitTelemetryEvent("feature_used", { feature: "browser" });
    expect(emitter.recentEvents()).toHaveLength(2);
    consent.setEnabled(false);
    expect(emitter.recentEvents()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    await emitter.settled();
    expect(sink.batches).toEqual([]);
  });

  it("drops a batch at flush when consent was turned off on the shared file", async () => {
    const { home, sink, emitter } = await setup();
    const consent = createTelemetryConsent({ homeDir: home, snapshot: {} });
    consent.setEnabled(true);
    emitter.emitTelemetryEvent("feature_used", { feature: "mcp" });
    const other = createTelemetryConsent({ homeDir: home, snapshot: {} });
    other.setEnabled(false);
    await emitter.flush();
    expect(sink.batches).toEqual([]);
    expect(emitter.recentEvents()).toEqual([
      expect.objectContaining({ name: "feature_used", status: "dropped" }),
    ]);
  });

  it("flushes on shutdown and does not retry a failed batch", async () => {
    const { consent, sink, emitter } = await setup();
    await enable(consent);
    sink.failNext();
    emitter.emitTelemetryEvent("feature_used", { feature: "channel" });
    await emitter.flush();
    expect(sink.batches).toEqual([]);
    expect(emitter.recentEvents()[0]?.status).toBe("dropped");
    emitter.emitTelemetryEvent("feature_used", { feature: "artifact" });
    await emitter.shutdown();
    expect(sink.batches).toHaveLength(1);
    expect(sink.batches[0]?.events).toHaveLength(1);
    expect(sink.batches[0]?.events[0]?.properties).toEqual({ feature: "artifact" });
  });

  it("does not throw into the caller when the sink throws or hangs", async () => {
    const hanging = await setup();
    await enable(hanging.consent);
    hanging.sink.hangNext();
    expect(() => hanging.emitter.emitTelemetryEvent("feature_used", { feature: "mcp" })).not.toThrow();
    let settled = false;
    const done = hanging.emitter.shutdown().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
    expect(hanging.sink.batches).toEqual([]);
    expect(hanging.emitter.recentEvents()[0]?.status).toBe("dropped");

    const throwing = await setup();
    await enable(throwing.consent);
    throwing.sink.failNext(new Error("boom"));
    expect(() => throwing.emitter.emitTelemetryEvent("feature_used", { feature: "browser" })).not.toThrow();
    await expect(throwing.emitter.flush()).resolves.toBeUndefined();
    expect(throwing.sink.batches).toEqual([]);
  });

  it("throws invalid events only when strict", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-telemetry-strict-"));
    dirs.push(home);
    const consent = createTelemetryConsent({ homeDir: home, snapshot: {} });
    consent.setEnabled(true);
    const sink = createFakeTelemetrySink();
    const loose = createTelemetryEmitter({ consent, sink });
    emitters.push(loose);
    expect(() => loose.emitTelemetryEvent("nope", {})).not.toThrow();
    await loose.flush();
    expect(sink.batches).toEqual([]);

    const strictSink = createFakeTelemetrySink();
    const strict = createTelemetryEmitter({ consent, sink: strictSink, strict: true });
    emitters.push(strict);
    expect(() => strict.emitTelemetryEvent("nope", {})).toThrow(/Unknown telemetry event/);
    expect(() => strict.emitTelemetryEvent("feature_used", { feature: "nope" })).toThrow(/must be one of/);
    await strict.flush();
    expect(strictSink.batches).toEqual([]);
  });

  it("keeps only the last 50 recent events", async () => {
    const { consent, emitter } = await setup();
    await enable(consent);
    for (let i = 0; i < 55; i += 1) {
      emitter.emitTelemetryEvent("feature_used", { feature: i % 2 === 0 ? "mcp" : "browser" });
    }
    const events = emitter.recentEvents();
    expect(events).toHaveLength(50);
    expect(events[0]?.properties).toEqual({ feature: "mcp" });
    expect(events.every((event) => event.status === "queued")).toBe(true);
  });
});
