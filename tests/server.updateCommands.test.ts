import path from "node:path";
import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { resetTelemetryEnvSnapshotForTests, setTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import { probeInstallEnvironment } from "../src/update/installProbe.js";
import type { InstallDescriptor, InstallProbeInput } from "../src/update/types.js";
import { httpFixture } from "./fixtures/httpFixture.js";
import {
  MOCK_UPDATE_LATEST,
  npmPackumentBody,
  queueDockerTagCheck,
  queueGitHubReleases,
  queueRegistryResponse,
} from "./helpers/updateRegistryFixture.js";
import { withIsolatedHome } from "./helpers/projectContext.js";
import { PACKAGE_NAME } from "../src/package-meta.js";

const DRIVE = "d".repeat(32);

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
    if (url.startsWith("https://ghcr.io/")) {
      return fetch(`${fixtureUrl}/__ghcr__`, init);
    }
    if (url.startsWith(fixtureUrl)) {
      return fetch(url, init);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

function probeDescriptor(overrides: Partial<InstallProbeInput>): InstallDescriptor {
  const input: InstallProbeInput = {
    env: {},
    platform: "linux",
    entryRealpath: "/x/dist/cli.js",
    execPath: "/usr/bin/node",
    packageName: PACKAGE_NAME,
    dockerenvExists: false,
    exists: () => false,
    isWritable: () => true,
    ...overrides,
  };
  return probeInstallEnvironment(input);
}

const TARGET = MOCK_UPDATE_LATEST;


// The update check is off in CI; pin the snapshot so these tests do not depend on the runner's CI variable.
beforeEach(() => setTelemetryEnvSnapshotForTests({}));
afterEach(() => resetTelemetryEnvSnapshotForTests());

describe("update HTTP pinned commands", () => {
  it.each([
    ["pnpm-global", { entryRealpath: "/home/u/.local/share/pnpm/global/5/node_modules/stageflow/dist/cli.js", exists: (p: string) => p.endsWith("package.json") }, `pnpm add -g stageflow@${TARGET}`],
    ["yarn-global", { entryRealpath: "/home/u/.config/yarn/global/node_modules/stageflow/dist/cli.js", exists: (p: string) => p.endsWith("package.json") }, `yarn global add stageflow@${TARGET}`],
    ["bun-global", { entryRealpath: "/home/u/.bun/install/global/node_modules/stageflow/dist/cli.js", exists: (p: string) => p.endsWith("package.json") }, `bun add -g stageflow@${TARGET}`],
    ["npx", { entryRealpath: "/home/u/.npm/_npx/abc/node_modules/stageflow/dist/cli.js", exists: (p: string) => p.endsWith("package.json") }, `npx stageflow@${TARGET}`],
    ["project-local", { entryRealpath: "/app/node_modules/stageflow/dist/cli.js", exists: (p: string) => p.endsWith("package.json") }, `npm install stageflow@${TARGET}`],
  ] as const)(
    "%s capability pins commands to the exact version",
    async (_label, probeOverrides, expectedSnippet) => {
      await withIsolatedHome(async () => {
        const fixture = await httpFixture();
        try {
          const home = globalStageflowHome();
          const store = createRunStore({ rootDir: home, openerMode: "migrate" });
          process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
          queueRegistryResponse(
            fixture,
            npmPackumentBody({
              latest: TARGET,
              versions: { [TARGET]: { engines: { node: ">=20" } }, [PACKAGE_VERSION]: {} },
            }),
          );
          queueGitHubReleases(fixture, [{ tag_name: `v${TARGET}`, body: "notes", published_at: "2026-01-01T00:00:00Z" }]);

          const descriptor = probeDescriptor(probeOverrides);
          const started = await startMcpServer({
            agent: scriptedFakeAgent([]),
            cwd: home,
            rootDir: home,
            store,
            port: 0,
            mcpStateless: true,
            controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
            updateFetch: installFixtureFetch(fixture.url),
            updateProbe: () => descriptor,
            updateSkipSchedule: true,
          });
          try {
            const res = await fetch(`${started.url}/api/update/check`, {
              method: "POST",
              headers: { Authorization: `Bearer ${DRIVE}` },
            });
            const body = (await res.json()) as {
              capability: { kind: string; commands?: Array<{ text: string }> };
            };
            expect(body.capability.kind).toBe("command");
            const text = body.capability.commands?.map((c) => c.text).join("\n") ?? "";
            expect(text).toContain(expectedSnippet);
            expect(text).not.toContain("<version>");
          } finally {
            await closeServer(started.server);
          }
        } finally {
          delete process.env.STAGEFLOW_NPM_REGISTRY;
          await fixture.close();
        }
      });
    },
  );

  async function expectPinnedCommands(descriptor: InstallDescriptor, assert: (body: {
    installMethod: string;
    available: boolean;
    capability: { kind: string; reason?: string; commands?: Array<{ id: string; text: string }> };
  }) => void): Promise<void> {
    const fixture = await httpFixture();
    try {
      const home = globalStageflowHome();
      const store = createRunStore({ rootDir: home, openerMode: "migrate" });
      process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
      queueRegistryResponse(
        fixture,
        npmPackumentBody({
          latest: TARGET,
          versions: { [TARGET]: {}, [PACKAGE_VERSION]: {} },
        }),
      );
      if (descriptor.method === "docker") queueDockerTagCheck(fixture, true);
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
        updateProbe: () => descriptor,
        updateSkipSchedule: true,
      });
      try {
        const res = await fetch(`${started.url}/api/update/check`, {
          method: "POST",
          headers: { Authorization: `Bearer ${DRIVE}` },
        });
        const body = (await res.json()) as {
          installMethod: string;
          available: boolean;
          capability: { kind: string; reason?: string; commands?: Array<{ id: string; text: string }> };
        };
        expect(body.capability.kind).toBe("command");
        assert(body);
      } finally {
        await closeServer(started.server);
      }
    } finally {
      delete process.env.STAGEFLOW_NPM_REGISTRY;
      await fixture.close();
    }
  }

  it("pins prefix_not_writable npm global commands", async () => {
    await withIsolatedHome(async () => {
      const prefixRoot = "/usr/local";
      const prefixEntry = path.join(prefixRoot, "lib/node_modules/stageflow/dist/cli.js");
      const prefixExists = new Set([
        path.join(prefixRoot, "lib/node_modules/stageflow/package.json"),
        path.join(prefixRoot, "lib/node_modules"),
        path.join(prefixRoot, "bin"),
        path.join(prefixRoot, "bin/sf"),
        prefixEntry,
      ]);
      const prefixBlocked = probeDescriptor({
        entryRealpath: prefixEntry,
        exists: (p) => prefixExists.has(p) || prefixExists.has(path.normalize(p)),
        isWritable: () => false,
      });
      await expectPinnedCommands(prefixBlocked, (body) => {
        const commands = body.capability.commands ?? [];
        expect(body.capability.reason).toBe("prefix_not_writable");
        expect(commands.find((c) => c.id === "npm_global")?.text).toBe(`npm install -g stageflow@${TARGET}`);
        expect(commands.some((c) => c.id === "prefix_privilege_note")).toBe(true);
      });
    });
  });

  it("pins docker commands", async () => {
    await withIsolatedHome(async () => {
      const docker = probeDescriptor({ env: { STAGEFLOW_INSTALL_METHOD: "docker" }, dockerenvExists: true });
      await expectPinnedCommands(docker, (body) => {
        const commands = body.capability.commands ?? [];
        expect(body.available).toBe(true);
        expect(commands.find((c) => c.id === "docker_pull")?.text).toBe(
          `docker pull ghcr.io/tejasghutukade/stageflow:${TARGET}`,
        );
        expect(commands.some((c) => c.id === "docker_minor_tag_note")).toBe(true);
        expect(commands.find((c) => c.id === "docker_rollback_pull")?.text).toContain(PACKAGE_VERSION);
      });
    });
  });

  it("hides docker offers until the image tag exists on the registry", async () => {
    await withIsolatedHome(async () => {
      const fixture = await httpFixture();
      try {
        const home = globalStageflowHome();
        const store = createRunStore({ rootDir: home, openerMode: "migrate" });
        process.env.STAGEFLOW_NPM_REGISTRY = fixture.url;
        queueRegistryResponse(
          fixture,
          npmPackumentBody({
            latest: TARGET,
            versions: { [TARGET]: {}, [PACKAGE_VERSION]: {} },
          }),
        );
        queueDockerTagCheck(fixture, false);

        const docker = probeDescriptor({ env: { STAGEFLOW_INSTALL_METHOD: "docker" }, dockerenvExists: true });
        const started = await startMcpServer({
          agent: scriptedFakeAgent([]),
          cwd: home,
          rootDir: home,
          store,
          port: 0,
          mcpStateless: true,
          controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
          updateFetch: installFixtureFetch(fixture.url),
          updateProbe: () => docker,
          updateSkipSchedule: true,
        });
        try {
          const res = await fetch(`${started.url}/api/update/check`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DRIVE}` },
          });
          const body = (await res.json()) as { available: boolean; latest: string | null };
          expect(body.available).toBe(false);
          expect(body.latest).toBeNull();

        } finally {
          await closeServer(started.server);
        }

        await withIsolatedHome(async () => {
          const republishedFixture = await httpFixture();
          try {
            process.env.STAGEFLOW_NPM_REGISTRY = republishedFixture.url;
            queueRegistryResponse(
              republishedFixture,
              npmPackumentBody({
                latest: TARGET,
                versions: { [TARGET]: {}, [PACKAGE_VERSION]: {} },
              }),
            );
            queueDockerTagCheck(republishedFixture, true);
            queueGitHubReleases(republishedFixture, []);
            const republishedHome = globalStageflowHome();
            const republishedStore = createRunStore({ rootDir: republishedHome, openerMode: "migrate" });
            const republished = await startMcpServer({
              agent: scriptedFakeAgent([]),
              cwd: republishedHome,
              rootDir: republishedHome,
              store: republishedStore,
              port: 0,
              mcpStateless: true,
              controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE }),
              updateFetch: installFixtureFetch(republishedFixture.url),
              updateProbe: () => docker,
              updateSkipSchedule: true,
            });
            try {
              const again = await fetch(`${republished.url}/api/update/check`, {
                method: "POST",
                headers: { Authorization: `Bearer ${DRIVE}` },
              });
              const published = (await again.json()) as { available: boolean; latest: string | null };
              expect(published.available).toBe(true);
              expect(published.latest).toBe(TARGET);
            } finally {
              await closeServer(republished.server);
            }
          } finally {
            delete process.env.STAGEFLOW_NPM_REGISTRY;
            await republishedFixture.close();
          }
        });
      } finally {
        delete process.env.STAGEFLOW_NPM_REGISTRY;
        await fixture.close();
      }
    });
  });
});