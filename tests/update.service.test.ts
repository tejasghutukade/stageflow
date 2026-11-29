import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { resetTelemetryEnvSnapshotForTests, setTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { SETTINGS_FILE_NAME } from "../src/runtime/settingsFile.js";
import { resolveNpmRegistryUrl } from "../src/update/registryConfig.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { UpdateService } from "../src/update/updateService.js";
import { httpFixture } from "./fixtures/httpFixture.js";
import {
  MOCK_UPDATE_LATEST,
  npmPackumentBody,
  queueGitHubReleases,
  queueRegistryResponse,
} from "./helpers/updateRegistryFixture.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { withIsolatedHome } from "./helpers/projectContext.js";
import { globalStageflowHome } from "../src/project/globalHome.js";

const npmGlobal: InstallDescriptor = {
  method: "npm-global",
  capability: { kind: "auto" },
  packageDir: "/pkg",
  globalPrefix: "/usr/local",
};

function fetchVia(fixtureUrl: string): typeof fetch {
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
    return fetch(url, init);
  };
}


// The update check is off in CI; pin the snapshot so these tests do not depend on the runner's CI variable.
beforeEach(() => setTelemetryEnvSnapshotForTests({}));
afterEach(() => resetTelemetryEnvSnapshotForTests());

describe("UpdateService", () => {
  it("still offers an update when GitHub notes fail", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: MOCK_UPDATE_LATEST,
            versions: { [MOCK_UPDATE_LATEST]: {}, [PACKAGE_VERSION]: {} },
          }),
        );
        fixture.queue.push({ status: 500, body: "fail" });
        const service = new UpdateService({
          homeDir: globalStageflowHome(),
          currentVersion: PACKAGE_VERSION,
          env: { STAGEFLOW_NPM_REGISTRY: fixture.url },
          fetch: fetchVia(fixture.url),
          probe: () => npmGlobal,
          skipSchedule: true,
        });
        try {
          const { status } = await service.checkNow();
          expect(status.available).toBe(true);
          expect(status.releases[0]?.notes).toBe("");
        } finally {
          service.dispose();
        }
      } finally {
        await fixture.close();
      }
    });
  });
});
type Recorded = { url: string; headers: Record<string, string> };

function fakeFetch(
  packument: unknown,
  github: unknown = [],
  record: Recorded[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    record.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    const body = url.startsWith("https://api.github.com/") ? github : packument;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function makeService(
  home: string,
  overrides: Partial<ConstructorParameters<typeof UpdateService>[0]> = {},
): UpdateService {
  return new UpdateService({
    homeDir: home,
    currentVersion: "0.9.0",
    runningNode: "20.18.0",
    env: {},
    telemetryCi: "false",
    probe: () => npmGlobal,
    skipSchedule: true,
    fetch: fakeFetch(npmPackumentBody({ latest: "0.10.1", versions: { "0.9.0": {}, "0.10.0": {}, "0.10.1": {} } })),
    ...overrides,
  });
}

describe("UpdateService status rules", () => {
  it("orders release notes by semver, not text", async () => {
    await withIsolatedHome(async () => {
      const service = makeService(globalStageflowHome());
      try {
        const { status } = await service.checkNow();
        expect(status.kind).toBe("minor");
        expect(status.releases.map((r) => r.version)).toEqual(["0.10.0", "0.10.1"]);
      } finally {
        service.dispose();
      }
    });
  });

  it("keeps a fresh cache across a restart and drops it after an update to a new version", async () => {
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      const first = makeService(home);
      await first.checkNow();
      first.dispose();

      const sameVersion = makeService(home, { fetch: (() => { throw new Error("no fetch"); }) as unknown as typeof fetch });
      expect(sameVersion.getStatus().available).toBe(true);
      sameVersion.dispose();

      const updated = makeService(home, { currentVersion: "0.10.1" });
      expect(updated.getStatus().available).toBe(false);
      expect(updated.getStatus().latest).toBeNull();
      updated.dispose();
    });
  });

  it("expires the cache after the check interval", async () => {
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      let now = Date.parse("2026-11-01T00:00:00Z");
      const first = makeService(home, { now: () => now });
      await first.checkNow();
      first.dispose();
      now += 13 * 60 * 60 * 1000;
      const later = makeService(home, { now: () => now });
      expect(later.getStatus().checkedAt).toBeNull();
      later.dispose();
    });
  });

  it.each([
    ["env", { env: { STAGEFLOW_UPDATE_CHECK: "0" } }],
    ["ci", { telemetryCi: "true" }],
    ["managed", { probe: () => ({ ...npmGlobal, method: "managed" as const }) }],
    ["source", { probe: () => ({ ...npmGlobal, method: "source" as const }) }],
  ] as const)("disables checks for %s and never fetches", async (reason, overrides) => {
    await withIsolatedHome(async () => {
      const calls: Recorded[] = [];
      const service = makeService(globalStageflowHome(), {
        ...overrides,
        fetch: fakeFetch({}, [], calls),
      });
      try {
        const { status } = await service.checkNow();
        expect(status.checksEnabled).toBe(false);
        expect(status.checksDisabledReason).toBe(reason);
        expect(calls).toHaveLength(0);
      } finally {
        service.dispose();
      }
    });
  });

  it("disables checks from the stored setting and hides an already cached update", async () => {
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      const service = makeService(home);
      try {
        await service.checkNow();
        expect(service.getStatus().available).toBe(true);
        writeFileSync(path.join(home, SETTINGS_FILE_NAME), JSON.stringify({ updateCheckEnabled: false }));
        const status = service.getStatus();
        expect(status.checksEnabled).toBe(false);
        expect(status.checksDisabledReason).toBe("setting");
        expect(status.available).toBe(false);
      } finally {
        service.dispose();
      }
    });
  });

  it("flags a release whose engines.node the running Node does not meet", async () => {
    await withIsolatedHome(async () => {
      const service = makeService(globalStageflowHome(), {
        fetch: fakeFetch(npmPackumentBody({ latest: "0.10.0", versions: { "0.10.0": { engines: { node: ">=22" } } } })),
      });
      try {
        const { status } = await service.checkNow();
        expect(status.available).toBe(true);
        expect(status.nodeOk).toBe(false);
        expect(status.enginesNode).toBe(">=22");
        expect(status.nodeUnsupportedReason).toBe("node_engine_unsupported");
        expect(status.capability).toEqual({ kind: "notify", reason: "node_engine_unsupported" });
      } finally {
        service.dispose();
      }
    });
  });

  it.each([
    ["0.10.0-rc.1", false],
    ["0.9.0", false],
    ["0.8.5", false],
    ["0.9.1", true],
  ])("latest %s -> available %s", async (latest, available) => {
    await withIsolatedHome(async () => {
      const service = makeService(globalStageflowHome(), {
        fetch: fakeFetch(npmPackumentBody({ latest, versions: { [latest]: {}, "0.9.0": {} } })),
      });
      try {
        const { status } = await service.checkNow();
        expect(status.available).toBe(available);
      } finally {
        service.dispose();
      }
    });
  });

  it("uses the configured registry and sends no identifying headers", async () => {
    await withIsolatedHome(async () => {
      const calls: Recorded[] = [];
      const service = makeService(globalStageflowHome(), {
        env: { STAGEFLOW_NPM_REGISTRY: "https://mirror.example/npm/", npm_config_registry: "https://other.example" },
        fetch: fakeFetch(npmPackumentBody({ latest: "0.9.0", versions: { "0.9.0": {} } }), [], calls),
      });
      try {
        await service.checkNow();
        expect(calls[0]?.url).toBe("https://mirror.example/npm/stageflow");
        const sent = JSON.stringify(calls);
        expect(sent).not.toContain("0.9.0");
        expect(Object.keys(calls[0]!.headers).map((h) => h.toLowerCase()).sort()).toEqual(["accept", "user-agent"]);
      } finally {
        service.dispose();
      }
    });
  });

  it("falls back to npm_config_registry, then the public registry", () => {
    expect(resolveNpmRegistryUrl({ npm_config_registry: "https://corp.example/" })).toBe("https://corp.example");
    expect(resolveNpmRegistryUrl({})).toBe("https://registry.npmjs.org");
  });

  it("marks skipped when the stored skip matches latest and clears when latest moves", async () => {
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      const first = makeService(home);
      try {
        const { status } = await first.checkNow();
        expect(status.latest).toBe("0.10.1");
        expect(first.skipLatest().ok).toBe(true);
        expect(first.getStatus().skipped).toBe(true);
        expect(first.unskip().skipped).toBe(false);
        first.skipLatest();
      } finally {
        first.dispose();
      }

      const bumped = makeService(home, {
        fetch: fakeFetch(
          npmPackumentBody({ latest: "0.10.2", versions: { "0.10.2": {}, "0.10.1": {}, "0.9.0": {} } }),
        ),
      });
      try {
        await bumped.checkNow();
        expect(bumped.getStatus().skipped).toBe(false);
        expect(bumped.getStatus().latest).toBe("0.10.2");
      } finally {
        bumped.dispose();
      }
    });
  });

  it("sanitizes release notes to inert text", async () => {
    await withIsolatedHome(async () => {
      const service = makeService(globalStageflowHome(), {
        fetch: fakeFetch(
          npmPackumentBody({ latest: "0.9.1", versions: { "0.9.1": {} } }),
          [{ tag_name: "v0.9.1", body: "<script>alert(1)</script><b>Fixed</b> a bug" }],
        ),
      });
      try {
        const { status } = await service.checkNow();
        expect(status.releases[0]?.notes).not.toMatch(/<|>/);
        expect(status.releases[0]?.notes).toContain("Fixed");
      } finally {
        service.dispose();
      }
    });
  });
});
