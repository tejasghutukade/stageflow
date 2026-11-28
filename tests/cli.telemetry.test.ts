import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTelemetryCommand } from "../src/cli/telemetryCommand.js";
import { globalStageflowHome, resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createTelemetryConsent } from "../src/telemetry/consent.js";
import {
  readTelemetryEnvSnapshot,
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { TOOL_META } from "../src/toolkit/meta.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const dirs: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  resetGlobalStageflowHomeForTests();
  resetTelemetryEnvSnapshotForTests();
});

beforeEach(() => {
  setTelemetryEnvSnapshotForTests({});
});

async function freshHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "sf-tel-cli-"));
  dirs.push(home);
  bindStageflowHomeForTests(home);
  return home;
}

describe("sf telemetry", () => {
  it("registers no MCP tool for product telemetry consent", () => {
    const names = Object.keys(TOOL_META).filter((name) => /telemetry/i.test(name));
    expect(names).toEqual([]);
  });

  it("status on a fresh home: disabled, unlocked, install id", async () => {
    await freshHome();
    const logs: string[] = [];
    const code = runTelemetryCommand(["status"], {
      io: { log: (line) => logs.push(line), error: () => undefined },
    });
    expect(code).toBe(0);
    expect(logs).toEqual(
      expect.arrayContaining([
        "enabled: no",
        "stored: no",
        "lock: none",
        expect.stringMatching(/^install_id: /),
      ]),
    );
    const id = logs.find((l) => l.startsWith("install_id: "))!.slice("install_id: ".length);
    expect(id).toMatch(UUID);
  });

  it("--json status prints one JSON object of the state shape", async () => {
    await freshHome();
    const lines: string[] = [];
    const code = runTelemetryCommand(["status", "--json"], {
      io: { log: (line) => lines.push(line), error: () => undefined },
    });
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    const state = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(state).toEqual({
      enabled: false,
      storedEnabled: false,
      locked: null,
      forcedOn: false,
      installId: expect.stringMatching(UUID),
      promptedVersion: null,
      decidedAt: null,
    });
  });

  it("on then status persists; off turns it off", async () => {
    const home = await freshHome();
    expect(runTelemetryCommand(["on"])).toBe(0);
    expect(runTelemetryCommand(["status"])).toBe(0);
    const file = JSON.parse(await readFile(path.join(home, "telemetry.json"), "utf8")) as {
      enabled: boolean;
    };
    expect(file.enabled).toBe(true);
    expect(runTelemetryCommand(["off"])).toBe(0);
    const again = JSON.parse(await readFile(path.join(home, "telemetry.json"), "utf8")) as {
      enabled: boolean;
    };
    expect(again.enabled).toBe(false);
  });

  it("with DO_NOT_TRACK=1 in the startup snapshot: locked env, on refuses", async () => {
    await freshHome();
    setTelemetryEnvSnapshotForTests({ doNotTrack: "1" });
    const logs: string[] = [];
    const err: string[] = [];
    expect(
      runTelemetryCommand(["status"], {
        io: { log: (l) => logs.push(l), error: (l) => err.push(l) },
      }),
    ).toBe(0);
    expect(logs.join("\n")).toMatch(/lock: env \(DO_NOT_TRACK\)/);
    logs.length = 0;
    err.length = 0;
    expect(
      runTelemetryCommand(["on"], {
        io: { log: (l) => logs.push(l), error: (l) => err.push(l) },
      }),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/Telemetry consent is locked \(DO_NOT_TRACK\)/);
    const state = createTelemetryConsent({
      homeDir: globalStageflowHome(),
      snapshot: readTelemetryEnvSnapshot(),
    }).getState();
    expect(state).toMatchObject({ enabled: false, storedEnabled: false, locked: "env" });
  });

  it("reports STAGEFLOW_TELEMETRY=0 and CI=true locks", async () => {
    await freshHome();
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "0" });
    let logs: string[] = [];
    let err: string[] = [];
    runTelemetryCommand(["status"], {
      io: { log: (l) => logs.push(l), error: () => undefined },
    });
    expect(logs.some((l) => l.includes("STAGEFLOW_TELEMETRY=0"))).toBe(true);
    logs = [];
    err = [];
    expect(
      runTelemetryCommand(["on"], {
        io: { log: (l) => logs.push(l), error: (l) => err.push(l) },
      }),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/STAGEFLOW_TELEMETRY=0/);

    setTelemetryEnvSnapshotForTests({ ci: "true" });
    logs = [];
    err = [];
    runTelemetryCommand(["status"], {
      io: { log: (l) => logs.push(l), error: () => undefined },
    });
    expect(logs.some((l) => l.includes("CI=true"))).toBe(true);
    logs = [];
    err = [];
    expect(
      runTelemetryCommand(["on"], {
        io: { log: (l) => logs.push(l), error: (l) => err.push(l) },
      }),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/CI=true/);
  });

  it("STAGEFLOW_TELEMETRY=1 forces on without a lock", async () => {
    await freshHome();
    setTelemetryEnvSnapshotForTests({ stageflowTelemetry: "1" });
    const logs: string[] = [];
    expect(
      runTelemetryCommand(["status"], {
        io: { log: (l) => logs.push(l), error: () => undefined },
      }),
    ).toBe(0);
    expect(logs).toContain("enabled: yes");
    expect(logs).toContain("lock: none");
    expect(logs).toContain("note: Telemetry is forced on by STAGEFLOW_TELEMETRY=1");
    expect(
      createTelemetryConsent({
        homeDir: globalStageflowHome(),
        snapshot: readTelemetryEnvSnapshot(),
      }).isTelemetryEnabled(),
    ).toBe(true);
  });

  it("missing or unknown subcommand exits non-zero with usage", () => {
    const err: string[] = [];
    expect(
      runTelemetryCommand([], { io: { log: () => undefined, error: (l) => err.push(l) } }),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/sf telemetry status/);
    err.length = 0;
    expect(
      runTelemetryCommand(["nope"], { io: { log: () => undefined, error: (l) => err.push(l) } }),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/Unknown telemetry subcommand: nope/);
    expect(err.join("\n")).toMatch(/sf telemetry status/);
  });
});