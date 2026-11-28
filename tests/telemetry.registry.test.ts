import { describe, expect, it } from "vitest";
import {
  DURATION_BUCKETS,
  FEATURE_USED,
  RUN_ORIGINS,
  STAGE_COUNT_BUCKETS,
  TELEMETRY_EVENT_NAMES,
  TELEMETRY_INSTALL_TYPES,
  TELEMETRY_OS,
  TELEMETRY_PROVIDER_KINDS,
  describeRegistry,
  durationBucket,
  stageCountBucket,
  telemetryRunStatus,
  validate,
  type TelemetryEventProperties,
} from "../src/telemetry/registry.js";
import { telemetryHostProperties } from "../src/telemetry/host.js";
import {
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";

const hostProps: TelemetryEventProperties["host_started"] = {
  app_version: "0.69.0",
  os: "linux",
  install_type: "npm",
  node_major: 22,
};

describe("telemetry registry", () => {
  it("rejects unknown events, unknown properties, extra keys, and free-form strings", () => {
    expect(validate("page_view", {}).ok).toBe(false);
    expect(validate("feature_used", { feature: "mcp", note: "hello" }).ok).toBe(false);
    expect(validate("feature_used", { message: "the user typed this" }).ok).toBe(false);
    expect(validate("run_finished", {
      status: "failed",
      duration_bucket: "lt_10s",
      stage_count_bucket: "1",
      origin: "cli",
      detail: "something went wrong",
    }).ok).toBe(false);
    const unknown = validate("nope", { feature: "mcp" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toMatch(/Unknown telemetry event/);
  });

  it("rejects out-of-enum values and wrong types", () => {
    expect(validate("host_started", { ...hostProps, os: "freebsd" }).ok).toBe(false);
    expect(validate("host_started", { ...hostProps, node_major: "22" }).ok).toBe(false);
    expect(validate("host_started", { ...hostProps, node_major: 1.5 }).ok).toBe(false);
    expect(validate("host_started", { ...hostProps, node_major: 100 }).ok).toBe(false);
    expect(validate("host_started", { ...hostProps, node_major: -1 }).ok).toBe(false);
    expect(validate("run_finished", {
      status: "running",
      duration_bucket: "lt_10s",
      stage_count_bucket: "1",
      origin: "cli",
    }).ok).toBe(false);
  });

  it("rejects secret-looking strings and paths", () => {
    const base = {
      status: "failed" as const,
      duration_bucket: "lt_10s" as const,
      stage_count_bucket: "1" as const,
      origin: "cli" as const,
    };
    expect(validate("run_finished", { ...base, error_code: "sk-abcdefghijklmnopqrstuvwxyz" }).ok).toBe(false);
    expect(validate("run_finished", { ...base, error_code: "/Users/me/proj" }).ok).toBe(false);
    expect(validate("run_finished", { ...base, error_code: "src\\secret\\file" }).ok).toBe(false);
    expect(validate("host_started", { ...hostProps, app_version: "/tmp/stageflow" }).ok).toBe(false);
    expect(validate("feature_used", { feature: "mcp", path: "/var/log/stageflow" }).ok).toBe(false);
    expect(validate("run_finished", { ...base, error_code: "hello world" }).ok).toBe(false);
  });

  it("accepts every event and every allowed enum value", () => {
    expect(validate("host_started", hostProps).ok).toBe(true);
    expect(validate("heartbeat", hostProps).ok).toBe(true);
    for (const os of TELEMETRY_OS) {
      expect(validate("host_started", { ...hostProps, os }).ok).toBe(true);
    }
    for (const install_type of TELEMETRY_INSTALL_TYPES) {
      expect(validate("host_started", { ...hostProps, install_type }).ok).toBe(true);
    }
    expect(validate("host_started", { ...hostProps, node_major: 0 }).ok).toBe(true);
    expect(validate("host_started", { ...hostProps, node_major: 99 }).ok).toBe(true);
    expect(validate("host_started", { ...hostProps, app_version: PACKAGE_VERSION }).ok).toBe(true);
    for (const provider_kind of TELEMETRY_PROVIDER_KINDS) {
      expect(validate("provider_connected", { provider_kind }).ok).toBe(true);
    }
    for (const status of ["succeeded", "failed", "cancelled", "other"] as const) {
      for (const duration_bucket of DURATION_BUCKETS) {
        for (const stage_count_bucket of STAGE_COUNT_BUCKETS) {
          for (const origin of RUN_ORIGINS) {
            expect(validate("run_finished", { status, duration_bucket, stage_count_bucket, origin }).ok).toBe(true);
          }
        }
      }
    }
    expect(validate("run_finished", {
      status: "failed",
      duration_bucket: "gt_30m",
      stage_count_bucket: "gt_10",
      origin: "mcp",
      error_code: "STAGE_FAILED",
    }).ok).toBe(true);
    for (const status of ["ok", "error", "cancelled"] as const) {
      expect(validate("agent_turn_finished", { status }).ok).toBe(true);
      expect(validate("agent_turn_finished", { status, error_code: "TURN_FAILED" }).ok).toBe(true);
    }
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      expect(validate("eval_run_finished", { status }).ok).toBe(true);
    }
    for (const feature of FEATURE_USED) {
      expect(validate("feature_used", { feature }).ok).toBe(true);
    }
  });

  it("describes every event and property", () => {
    const listing = describeRegistry();
    expect(JSON.parse(JSON.stringify(listing))).toEqual(listing);
    expect(listing.events.map((event) => event.name)).toEqual([...TELEMETRY_EVENT_NAMES]);
    for (const event of listing.events) {
      expect(event.description.trim().length).toBeGreaterThan(0);
      expect(event.properties.length).toBeGreaterThan(0);
      for (const property of event.properties) {
        expect(property.description.trim().length).toBeGreaterThan(0);
        expect(property.key.length).toBeGreaterThan(0);
        expect(property.required).toBeTypeOf("boolean");
      }
    }
    const version = listing.events
      .find((event) => event.name === "host_started")
      ?.properties.find((property) => property.key === "app_version");
    expect(version).toMatchObject({ type: "pattern", required: true, maxLength: 32 });
    const code = listing.events
      .find((event) => event.name === "run_finished")
      ?.properties.find((property) => property.key === "error_code");
    expect(code).toMatchObject({ type: "pattern", required: false, maxLength: 64 });
  });

  it("buckets duration and stage count and maps run status", () => {
    expect(durationBucket(0)).toBe("lt_10s");
    expect(durationBucket(9_999)).toBe("lt_10s");
    expect(durationBucket(10_000)).toBe("10s_1m");
    expect(durationBucket(59_999)).toBe("10s_1m");
    expect(durationBucket(60_000)).toBe("1m_5m");
    expect(durationBucket(299_999)).toBe("1m_5m");
    expect(durationBucket(300_000)).toBe("5m_30m");
    expect(durationBucket(1_799_999)).toBe("5m_30m");
    expect(durationBucket(1_800_000)).toBe("gt_30m");
    expect(durationBucket(-1)).toBe("lt_10s");
    expect(durationBucket(Number.NaN)).toBe("lt_10s");
    expect(stageCountBucket(0)).toBe("1");
    expect(stageCountBucket(1)).toBe("1");
    expect(stageCountBucket(2)).toBe("2_3");
    expect(stageCountBucket(3)).toBe("2_3");
    expect(stageCountBucket(4)).toBe("4_10");
    expect(stageCountBucket(10)).toBe("4_10");
    expect(stageCountBucket(10.9)).toBe("4_10");
    expect(stageCountBucket(11)).toBe("gt_10");
    expect(telemetryRunStatus("succeeded")).toBe("succeeded");
    expect(telemetryRunStatus("failed")).toBe("failed");
    expect(telemetryRunStatus("cancelled")).toBe("cancelled");
    expect(telemetryRunStatus("created")).toBe("other");
    expect(telemetryRunStatus("queued")).toBe("other");
    expect(telemetryRunStatus("running")).toBe("other");
  });

  it("includes the Pi provider ids plus cursor and other", async () => {
    const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
    const ids = builtinProviders().map((provider: { id: string }) => provider.id);
    for (const id of ids) expect(TELEMETRY_PROVIDER_KINDS).toContain(id);
    expect(TELEMETRY_PROVIDER_KINDS).toContain("cursor");
    expect(TELEMETRY_PROVIDER_KINDS).toContain("other");
    expect(new Set(TELEMETRY_PROVIDER_KINDS).size).toBe(TELEMETRY_PROVIDER_KINDS.length);
  });

  it("classifies the host context", () => {
    const docker = telemetryHostProperties({
      env: { STAGEFLOW_IN_DOCKER: "1" },
      ci: "true",
      platform: "linux",
      version: "1.2.3",
      nodeVersion: "22.1.0",
      modulePath: "/app/dist/telemetry/host.js",
    });
    expect(docker).toEqual({
      app_version: "1.2.3",
      os: "linux",
      install_type: "docker",
      node_major: 22,
    });
    expect(telemetryHostProperties({
      env: {},
      ci: "true",
      platform: "freebsd",
      modulePath: "/app/dist/telemetry/host.js",
    }).install_type).toBe("ci");
    expect(telemetryHostProperties({
      env: {},
      ci: "",
      platform: "win32",
      modulePath: "/pkg/node_modules/stageflow/dist/telemetry/host.js",
    })).toMatchObject({ os: "win32", install_type: "npm" });
    expect(telemetryHostProperties({
      env: {},
      ci: undefined,
      modulePath: "/repo/src/telemetry/host.ts",
    }).install_type).toBe("source");
    expect(telemetryHostProperties({ nodeVersion: "100.0.0" }).node_major).toBe(99);
    setTelemetryEnvSnapshotForTests({});
    expect(["npm", "source", "docker", "ci"]).toContain(telemetryHostProperties().install_type);
    resetTelemetryEnvSnapshotForTests();
  });
});
