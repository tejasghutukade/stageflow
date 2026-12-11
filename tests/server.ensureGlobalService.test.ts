import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureGlobalService,
  probeStageflowHost,
  hostBaseUrl,
  isNoAutostartEnabled,
  otherHostHomeMessage,
  SF_SERVICE_CHILD,
  STAGEFLOW_NO_AUTOSTART,
  type ServiceProbeResult,
} from "../src/server/ensureGlobalService.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import {
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { DEFAULT_PORT } from "../src/server/createHttpHost.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const cliEntry = path.join(repoRoot, "src", "cli.ts");

describe("isNoAutostartEnabled", () => {
  it("is truthy when set and not empty/0/false (case-insensitive)", () => {
    expect(isNoAutostartEnabled({})).toBe(false);
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: undefined })).toBe(
      false,
    );
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "" })).toBe(false);
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "   " })).toBe(
      false,
    );
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "0" })).toBe(false);
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "false" })).toBe(
      false,
    );
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "FALSE" })).toBe(
      false,
    );
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "False" })).toBe(
      false,
    );
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "1" })).toBe(true);
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "true" })).toBe(
      true,
    );
    expect(isNoAutostartEnabled({ [STAGEFLOW_NO_AUTOSTART]: "yes" })).toBe(true);
  });
});

describe("ensureGlobalService", () => {
  it("no-ops without spawning when the service is already up", async () => {
    let spawnCalls = 0;
    const result = await ensureGlobalService({
      probeHost: async () => "up",
      spawnFn: (() => {
        spawnCalls += 1;
        throw new Error("should not spawn");
      }) as unknown as typeof spawn,
    });

    expect(result).toEqual({ ok: true, alreadyRunning: true });
    expect(spawnCalls).toBe(0);
  });

  it("fails fast with port_occupied when something unhealthy already holds the port, without spawning", async () => {
    let spawnCalls = 0;
    const result = await ensureGlobalService({
      probeHost: async () => "unhealthy",
      spawnFn: (() => {
        spawnCalls += 1;
        throw new Error("should not spawn");
      }) as unknown as typeof spawn,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("port_occupied");
      expect(result.message).toContain(String(DEFAULT_PORT));
    }
    expect(spawnCalls).toBe(0);
  });

  it("reports another data directory when home_id differs", async () => {
    let spawnCalls = 0;
    const result = await ensureGlobalService({
      probeHost: async () => "other_home",
      spawnFn: (() => {
        spawnCalls += 1;
        throw new Error("should not spawn");
      }) as unknown as typeof spawn,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("port_occupied");
      expect(result.message).toBe(otherHostHomeMessage(DEFAULT_PORT));
    }
    expect(spawnCalls).toBe(0);
  });

  it("names an older Stageflow Host instead of calling it a foreign process", async () => {
    let spawnCalls = 0;
    const result = await ensureGlobalService({
      probeHost: async () => "old_stageflow",
      spawnFn: (() => {
        spawnCalls += 1;
        throw new Error("should not spawn");
      }) as unknown as typeof spawn,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("old_host_running");
      expect(result.message).toContain("older Stageflow Host");
    }
    expect(spawnCalls).toBe(0);
  });

  it("with STAGEFLOW_NO_AUTOSTART and no host: returns autostart_disabled without spawning or creating service.log", async () => {
    await withIsolatedHome(async () => {
      let spawnCalls = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () => "unreachable",
        spawnFn: (() => {
          spawnCalls += 1;
          throw new Error("should not spawn");
        }) as unknown as typeof spawn,
        env: { [STAGEFLOW_NO_AUTOSTART]: "1" },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("autostart_disabled");
        expect(result.message).toContain(hostBaseUrl());
        expect(result.message).toMatch(/sf mcp/);
        expect(result.message.toLowerCase()).not.toMatch(/unset/);
      }
      expect(spawnCalls).toBe(0);
      expect(
        existsSync(path.join(globalStageflowHome(), "service.log")),
      ).toBe(false);
    });
  });

  it("still no-ops when already up even with STAGEFLOW_NO_AUTOSTART set", async () => {
    let spawnCalls = 0;
    const result = await ensureGlobalService({
      probeHost: async () => "up",
      spawnFn: (() => {
        spawnCalls += 1;
        throw new Error("should not spawn");
      }) as unknown as typeof spawn,
      env: { [STAGEFLOW_NO_AUTOSTART]: "1" },
    });
    expect(result).toEqual({ ok: true, alreadyRunning: true });
    expect(spawnCalls).toBe(0);
  });

  it("spawns detached and reports success once the service becomes healthy", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["unreachable", "unreachable", "up"];
      let probeIndex = 0;
      const spawnCalls: Array<{ command: string; args: string[] }> = [];

      const fakeSpawn = ((command: string, args: string[]) => {
        spawnCalls.push({ command, args });
        return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
      }) as unknown as typeof spawn;

      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () => probeResults[Math.min(probeIndex++, probeResults.length - 1)],
        spawnFn: fakeSpawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
      });

      expect(result).toEqual({ ok: true, alreadyRunning: false });
      expect(spawnCalls).toHaveLength(1);
      // cliEntry is raw TS source here, so ensureGlobalService routes it
      // through the same tsx loader `npm run dev` uses.
      expect(spawnCalls[0]?.args).toEqual([
        fileURLToPath(import.meta.resolve("tsx/cli")),
        cliEntry,
        "mcp",
        "--port",
        String(DEFAULT_PORT),
      ]);

      const logPath = path.join(globalStageflowHome(), "service.log");
      const logContent = await readFile(logPath, "utf8").catch(() => "");
      expect(logContent).toBe("");
      expect((await stat(logPath)).mode & 0o777).toBe(0o600);
    });
  });

  it("reports spawn_failed when the spawn call itself throws", async () => {
    await withIsolatedHome(async () => {
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () => "unreachable",
        spawnFn: (() => {
          throw new Error("boom");
        }) as unknown as typeof spawn,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("spawn_failed");
        expect(result.message).toContain("boom");
      }
    });
  });

  it("reports timed_out when the service never becomes healthy after spawning", async () => {
    await withIsolatedHome(async () => {
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () => "unreachable",
        spawnFn: (() => ({ unref: () => undefined })) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 20,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("timed_out");
      }
    });
  });

  it("spawns a non-loopback host with no token when generation is on", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["unreachable", "up"];
      let probeIndex = 0;
      let spawnCalls = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () =>
          probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
        spawnFn: (() => {
          spawnCalls += 1;
          return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
        }) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        env: { STAGEFLOW_BIND: "0.0.0.0", STAGEFLOW_REQUIRE_CONTROL_TOKEN: "1" },
      });

      expect(result).toEqual({ ok: true, alreadyRunning: false });
      expect(spawnCalls).toBe(1);
    });
  });

  it("spawns a non-loopback host when generation is on and unauthenticated bind is opted in", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["unreachable", "up"];
      let probeIndex = 0;
      let spawnCalls = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () =>
          probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
        spawnFn: (() => {
          spawnCalls += 1;
          return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
        }) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        env: {
          STAGEFLOW_BIND: "0.0.0.0",
          STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND: "1",
          STAGEFLOW_REQUIRE_CONTROL_TOKEN: "1",
        },
      });

      expect(result).toEqual({ ok: true, alreadyRunning: false });
      expect(spawnCalls).toBe(1);
    });
  });

  it("refuses a non-loopback host with no token when generation is off", async () => {
    await withIsolatedHome(async () => {
      let spawnCalls = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () => "unreachable",
        spawnFn: (() => {
          spawnCalls += 1;
          return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
        }) as unknown as typeof spawn,
        env: { STAGEFLOW_BIND: "0.0.0.0" },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("bind_refused");
      expect(spawnCalls).toBe(0);
    });
  });

  it("spawns the service child with SF_SERVICE_CHILD=1", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["unreachable", "up"];
      let probeIndex = 0;
      let childEnv: NodeJS.ProcessEnv | undefined;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () =>
          probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
        spawnFn: ((_command, _args, options) => {
          childEnv = options?.env;
          return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
        }) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        env: { STAGEFLOW_BIND: "127.0.0.1" },
      });
      expect(result).toEqual({ ok: true, alreadyRunning: false });
      expect(childEnv?.[SF_SERVICE_CHILD]).toBe("1");
    });
  });

  it("does not pass the startup DO_NOT_TRACK overwrite when the operator left it unset", async () => {
    const previous = process.env.DO_NOT_TRACK;
    process.env.DO_NOT_TRACK = "1";
    setTelemetryEnvSnapshotForTests({});
    try {
      await withIsolatedHome(async () => {
        const probeResults: ServiceProbeResult[] = ["unreachable", "up"];
        let probeIndex = 0;
        let childEnv: NodeJS.ProcessEnv | undefined;
        const result = await ensureGlobalService({
          cliEntry,
          probeHost: async () =>
            probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
          spawnFn: ((_command, _args, options) => {
            childEnv = options?.env;
            return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
          }) as unknown as typeof spawn,
          pollIntervalMs: 1,
          timeoutMs: 1000,
          env: { STAGEFLOW_BIND: "127.0.0.1" },
        });
        expect(result).toEqual({ ok: true, alreadyRunning: false });
        expect(childEnv).toBeDefined();
        expect(Object.prototype.hasOwnProperty.call(childEnv, "DO_NOT_TRACK")).toBe(false);
        expect(childEnv?.[SF_SERVICE_CHILD]).toBe("1");
        expect(childEnv?.OPENUI_TELEMETRY_DISABLED).toBe("1");
      });
    } finally {
      if (previous === undefined) delete process.env.DO_NOT_TRACK;
      else process.env.DO_NOT_TRACK = previous;
      resetTelemetryEnvSnapshotForTests();
    }
  });

  it("keeps DO_NOT_TRACK when the operator set it in the startup snapshot", async () => {
    const previous = process.env.DO_NOT_TRACK;
    process.env.DO_NOT_TRACK = "1";
    setTelemetryEnvSnapshotForTests({ doNotTrack: "1" });
    try {
      await withIsolatedHome(async () => {
        const probeResults: ServiceProbeResult[] = ["unreachable", "up"];
        let probeIndex = 0;
        let childEnv: NodeJS.ProcessEnv | undefined;
        const result = await ensureGlobalService({
          cliEntry,
          probeHost: async () =>
            probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
          spawnFn: ((_command, _args, options) => {
            childEnv = options?.env;
            return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
          }) as unknown as typeof spawn,
          pollIntervalMs: 1,
          timeoutMs: 1000,
          env: { STAGEFLOW_BIND: "127.0.0.1" },
        });
        expect(result).toEqual({ ok: true, alreadyRunning: false });
        expect(childEnv?.DO_NOT_TRACK).toBe("1");
      });
    } finally {
      if (previous === undefined) delete process.env.DO_NOT_TRACK;
      else process.env.DO_NOT_TRACK = previous;
      resetTelemetryEnvSnapshotForTests();
    }
  });

  it("waits for a starting Host instead of spawning another", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["starting", "starting", "up"];
      let probeIndex = 0;
      let spawnCalls = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () =>
          probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
        spawnFn: (() => {
          spawnCalls += 1;
          return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
        }) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        env: { STAGEFLOW_BIND: "127.0.0.1" },
      });
      expect(result).toEqual({ ok: true, alreadyRunning: true });
      expect(spawnCalls).toBe(0);
    });
  });

  it("reports another data directory when a starting Host turns out to use one", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["starting", "other_home"];
      let probeIndex = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () => probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
        spawnFn: (() => {
          throw new Error("should not spawn");
        }) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        env: { STAGEFLOW_BIND: "127.0.0.1" },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("port_occupied");
        expect(result.message).toContain("different data directory");
      }
    });
  });

  it("never creates host-id from the CLI side, and treats a Host as another directory when none exists here", async () => {
    const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const pathMod = await import("node:path");
    const { readStageflowHomeId } = await import("../src/diagnostics/checks.js");
    const home = mkdtempSync(pathMod.join(tmpdir(), "sf-cli-home-"));
    try {
      expect(readStageflowHomeId(home)).toBeUndefined();
      expect(existsSync(pathMod.join(home, "host-id"))).toBe(false);
      const http = await import("node:http");
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "live", service: "stageflow", home_id: "abcdef0123456789" }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        expect(
          await probeStageflowHost(`http://127.0.0.1:${port}`, { expectedHomeId: () => readStageflowHomeId(home) }),
        ).toBe("other_home");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      expect(existsSync(pathMod.join(home, "host-id"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("probes a booting Host from another data directory as other_home", async () => {
    const http = await import("node:http");
    for (const [homeId, expected] of [["other-home-id", "other_home"], ["mine", "starting"]] as const) {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "starting", service: "stageflow", home_id: homeId }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        expect(await probeStageflowHost(`http://127.0.0.1:${port}`, { expectedHomeId: "mine" })).toBe(expected);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("still spawns when STAGEFLOW_BIND is non-loopback and drive token is set", async () => {
    await withIsolatedHome(async () => {
      const probeResults: ServiceProbeResult[] = ["unreachable", "up"];
      let probeIndex = 0;
      let spawnCalls = 0;
      const result = await ensureGlobalService({
        cliEntry,
        probeHost: async () =>
          probeResults[Math.min(probeIndex++, probeResults.length - 1)]!,
        spawnFn: (() => {
          spawnCalls += 1;
          return { unref: () => undefined } as unknown as ReturnType<typeof spawn>;
        }) as unknown as typeof spawn,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        env: {
          STAGEFLOW_BIND: "0.0.0.0",
          STAGEFLOW_CONTROL_TOKEN: "d".repeat(32),
        },
      });

      expect(result).toEqual({ ok: true, alreadyRunning: false });
      expect(spawnCalls).toBe(1);
    });
  });
});

describe("ensureGlobalService integration", () => {
  let spawnedPid: number | undefined;

  afterEach(() => {
    if (spawnedPid !== undefined) {
      try {
        process.kill(spawnedPid);
      } catch {
        // already exited
      }
      spawnedPid = undefined;
    }
  });

  it.skipIf(!process.env.STAGEFLOW_TEST_INTEGRATION)(
    "really spawns `tsx src/cli.ts mcp` and observes it become healthy against an isolated HOME",
    async () => {
      await withIsolatedHome(async () => {
        const result = await ensureGlobalService({
          cliEntry,
          // ensureGlobalService already resolves cliEntry (raw TS) through
          // the tsx loader itself (see resolveSpawnArgs); args here already
          // starts with the tsx CLI path, so just run it directly.
          spawnFn: ((command, args, options) => {
            const child = spawn(command, args, {
              ...(options as object),
            });
            spawnedPid = child.pid;
            return child;
          }) as unknown as typeof spawn,
          timeoutMs: 20_000,
        });

        expect(result).toEqual({ ok: true, alreadyRunning: false });

        const health = await fetch(`http://127.0.0.1:${DEFAULT_PORT}/livez`);
        expect(health.status).toBe(200);
      });
    },
    30_000,
  );
});
