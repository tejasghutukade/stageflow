import { afterEach, describe, expect, it } from "vitest";
import allowlist from "../infra/telemetry-relay/src/allowlist.json" with { type: "json" };
import relay from "../infra/telemetry-relay/src/index.js";
import { MAX_BATCH_EVENTS, MAX_BODY_BYTES, sanitizeBatch } from "../infra/telemetry-relay/src/relay.js";
import { hostStartedProperties } from "../src/telemetry/hostFacts.js";
import { telemetryRelayAllowlist } from "../src/telemetry/registry.js";
import { startPosthogBatchFixture, type PosthogBatchFixture } from "./helpers/posthogBatchFixture.js";

const INSTALL_ID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const fixtures: PosthogBatchFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

function event(name: string, properties: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    event: name,
    distinct_id: INSTALL_ID,
    timestamp: new Date(NOW).toISOString(),
    properties: { ...properties, $ip: null, $process_person_profile: false },
    ...extra,
  };
}

function post(body: unknown, init: { path?: string; method?: string; ip?: string } = {}): Request {
  return new Request(`https://telemetry.stage-flow.dev${init.path ?? "/batch"}`, {
    method: init.method ?? "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": init.ip ?? "203.0.113.7" },
    ...(init.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

/**
 * The relay accepts exactly the registry. Regenerate after changing it:
 *   npx tsx scripts/generate-telemetry-relay-allowlist.ts
 */
describe("telemetry relay allowlist", () => {
  it("matches the registry", () => {
    expect(allowlist).toEqual(JSON.parse(JSON.stringify(telemetryRelayAllowlist())));
  });
});

describe("telemetry relay sanitizer", () => {
  it("keeps a registry event and forces the privacy flags", () => {
    const batch = sanitizeBatch(
      { batch: [event("run_finished", { status: "failed", duration_bucket: "1s_10s", stage_count_bucket: "2_5", origin: "ui" }, { properties: { status: "failed", duration_bucket: "1s_10s", stage_count_bucket: "2_5", origin: "ui", $ip: "198.51.100.4" } })] },
      allowlist,
      NOW,
    );
    expect(batch).toEqual([
      {
        event: "run_finished",
        distinct_id: INSTALL_ID,
        timestamp: new Date(NOW).toISOString(),
        properties: { status: "failed", duration_bucket: "1s_10s", stage_count_bucket: "2_5", origin: "ui", $ip: null, $process_person_profile: false },
      },
    ]);
  });

  it("drops unlisted events, free-form strings and bad install ids", () => {
    const batch = sanitizeBatch(
      {
        batch: [
          event("page_view", {}),
          event("feature_used", { feature: "sk-live-free-form" }),
          event("feature_used", { feature: "mcp" }, { distinct_id: "me@example.com" }),
          event("host_started", { ...hostStartedProperties(), node_major: -1 }),
          event("heartbeat", {}),
        ],
      },
      allowlist,
      NOW,
    );
    expect(batch?.map((entry) => entry.event)).toEqual(["heartbeat"]);
    expect(JSON.stringify(batch)).not.toMatch(/secret|sk-live|example\.com/);
  });

  it("strips properties the registry does not list instead of dropping the event", () => {
    const batch = sanitizeBatch(
      { batch: [event("feature_used", { feature: "browser", path: "/Users/me/secret", added_later: 3 })] },
      allowlist,
      NOW,
    );
    expect(batch).toHaveLength(1);
    expect(batch?.[0]?.properties).toEqual({ feature: "browser", $ip: null, $process_person_profile: false });
  });

  it("replaces a timestamp far from now", () => {
    const batch = sanitizeBatch({ batch: [event("heartbeat", {}, { timestamp: "1999-01-01T00:00:00Z" })] }, allowlist, NOW);
    expect(batch?.[0]?.timestamp).toBe(new Date(NOW).toISOString());
  });

  it("rejects a body that is not a batch or is too large", () => {
    expect(sanitizeBatch({ events: [] }, allowlist, NOW)).toBeNull();
    expect(sanitizeBatch({ batch: Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => event("heartbeat", {})) }, allowlist, NOW)).toBeNull();
  });
});

describe("telemetry relay worker", () => {
  async function upstream() {
    const fixture = await startPosthogBatchFixture();
    fixtures.push(fixture);
    return fixture;
  }

  it("forwards sanitized events to PostHog with its own key", async () => {
    const fixture = await upstream();
    const response = await relay.fetch(
      post({ batch: [event("heartbeat", {}), event("page_view", {})] }),
      { POSTHOG_PROJECT_KEY: "phc_relay_secret", POSTHOG_BATCH_URL: fixture.url },
    );
    expect(response.status).toBe(204);
    expect(fixture.bodies).toHaveLength(1);
    expect(fixture.bodies[0]!.api_key).toBe("phc_relay_secret");
    expect(fixture.bodies[0]!.batch.map((entry) => entry.event)).toEqual(["heartbeat"]);
  });

  it("ignores an api key sent by the client", async () => {
    const fixture = await upstream();
    await relay.fetch(post({ api_key: "phc_client", batch: [event("heartbeat", {})] }), {
      POSTHOG_PROJECT_KEY: "phc_relay_secret",
      POSTHOG_BATCH_URL: fixture.url,
    });
    expect(fixture.bodies[0]!.api_key).toBe("phc_relay_secret");
  });

  it("does not call PostHog when nothing survives", async () => {
    const fixture = await upstream();
    const response = await relay.fetch(post({ batch: [event("page_view", {})] }), {
      POSTHOG_PROJECT_KEY: "phc_relay_secret",
      POSTHOG_BATCH_URL: fixture.url,
    });
    expect(response.status).toBe(204);
    expect(fixture.bodies).toEqual([]);
  });

  it("answers other paths, methods, bad bodies, missing key and rate limits without forwarding", async () => {
    const fixture = await upstream();
    const env = { POSTHOG_PROJECT_KEY: "phc_relay_secret", POSTHOG_BATCH_URL: fixture.url };
    expect((await relay.fetch(post({ batch: [] }, { path: "/" }), env)).status).toBe(404);
    expect((await relay.fetch(post(null, { method: "GET" }), env)).status).toBe(405);
    expect((await relay.fetch(post("{not json"), env)).status).toBe(400);
    expect((await relay.fetch(post("x".repeat(MAX_BODY_BYTES + 1)), env)).status).toBe(413);
    expect((await relay.fetch(post({ batch: [event("heartbeat", {})] }), { POSTHOG_BATCH_URL: fixture.url })).status).toBe(503);
    const limited = { ...env, RATE_LIMITER: { limit: async () => ({ success: false }) } };
    expect((await relay.fetch(post({ batch: [event("heartbeat", {})] }), limited)).status).toBe(429);
    expect(fixture.bodies).toEqual([]);
  });

  it("returns 502 when PostHog fails", async () => {
    const response = await relay.fetch(post({ batch: [event("heartbeat", {})] }), {
      POSTHOG_PROJECT_KEY: "phc_relay_secret",
      POSTHOG_BATCH_URL: "http://127.0.0.1:1/batch/",
    });
    expect(response.status).toBe(502);
  });

  it("returns 502 when PostHog hangs past the upstream timeout", async () => {
    const fixture = await upstream();
    fixture.setHang(true);
    const response = await relay.fetch(post({ batch: [event("heartbeat", {})] }), {
      POSTHOG_PROJECT_KEY: "phc_relay_secret",
      POSTHOG_BATCH_URL: fixture.url,
      UPSTREAM_TIMEOUT_MS: "30",
    });
    expect(response.status).toBe(502);
    expect(fixture.bodies).toEqual([]);
  });
});
