import { describe, expect, it } from "vitest";
import {
  UPDATE_DISK_MULTIPLIER,
  UPDATE_PACKAGE_ALLOWANCE_BYTES,
} from "../src/update/constants.js";
import { installPathsFor, otherInstallProcesses } from "../src/update/processList.js";
import { runUpdatePreflight, type UpdatePreflightSignals } from "../src/update/preflight.js";
import type { InstallDescriptor } from "../src/update/types.js";

const npmGlobal: InstallDescriptor["capability"] = { kind: "auto" };

function quietSignals(overrides: Partial<UpdatePreflightSignals> = {}): UpdatePreflightSignals {
  return {
    activeStageCount: () => 0,
    evalRunsBusy: () => false,
    agentTurnsInFlight: () => 0,
    authorTurnsInFlight: () => 0,
    updateInProgress: () => false,
    hitlGatesWaitingCount: async () => 0,
    triggersDueSoonCount: async () => 0,
    inboundChannelsOrPublicChat: async () => false,
    ...overrides,
  };
}

describe("update preflight core", () => {
  it("rejects a version that is not the cached latest", async () => {
    const outcome = await runUpdatePreflight({
      version: "1.0.0",
      cachedLatest: "1.0.1",
      capability: npmGlobal,
      nodeOk: true,
      nodeUnsupportedReason: null,
      homeDir: "/home",
      signals: quietSignals(),
      readers: {
        readFreeBytes: async () => 1_000_000_000,
        readDatabaseBytes: () => 1_000,
        readProcessList: () => ({ ok: true, processes: [] }),
        installPaths: ["/pkg/stageflow"],
      },
    });
    expect(outcome).toEqual({ status: 409, code: "update_version_mismatch" });
  });

  it("flags low disk at the boundary", async () => {
    const estimated = 1_000;
    const required = estimated * UPDATE_DISK_MULTIPLIER + UPDATE_PACKAGE_ALLOWANCE_BYTES;
    const atBoundary = await runUpdatePreflight({
      version: "2.0.0",
      cachedLatest: "2.0.0",
      capability: npmGlobal,
      nodeOk: true,
      nodeUnsupportedReason: null,
      homeDir: "/home",
      signals: quietSignals(),
      readers: {
        readFreeBytes: async () => required - 1,
        readDatabaseBytes: () => estimated,
        readProcessList: () => ({ ok: true, processes: [] }),
        installPaths: ["/pkg/stageflow"],
      },
    });
    expect(atBoundary.status).toBe(200);
    if (atBoundary.status !== 200) return;
    expect(atBoundary.body.ok).toBe(false);
    expect(atBoundary.body.blockers.some((b) => b.code === "update_disk_low")).toBe(true);

    const above = await runUpdatePreflight({
      version: "2.0.0",
      cachedLatest: "2.0.0",
      capability: npmGlobal,
      nodeOk: true,
      nodeUnsupportedReason: null,
      homeDir: "/home",
      signals: quietSignals(),
      readers: {
        readFreeBytes: async () => required,
        readDatabaseBytes: () => estimated,
        readProcessList: () => ({ ok: true, processes: [] }),
        installPaths: ["/pkg/stageflow"],
      },
    });
    expect(above.status).toBe(200);
    if (above.status !== 200) return;
    expect(above.body.blockers.some((b) => b.code === "update_disk_low")).toBe(false);
  });

  it("blocks on other install processes and warns when the process list is unreadable", async () => {
    const processes = [
      { pid: 100, ppid: 1, command: "node /pkg/stageflow/dist/cli.js ui" },
      { pid: 200, ppid: 1, command: "node /pkg/stageflow/dist/cli.js mcp" },
    ];
    const blocked = await runUpdatePreflight({
      version: "2.0.0",
      cachedLatest: "2.0.0",
      capability: npmGlobal,
      nodeOk: true,
      nodeUnsupportedReason: null,
      homeDir: "/home",
      signals: quietSignals(),
      readers: {
        readFreeBytes: async () => 9_000_000_000,
        readDatabaseBytes: () => 1_000,
        readProcessList: () => ({ ok: true, processes }),
        hostPid: 100,
        installPaths: ["/pkg/stageflow"],
      },
    });
    expect(blocked.status).toBe(200);
    if (blocked.status !== 200) return;
    const other = blocked.body.blockers.find((b) => b.code === "update_other_processes");
    expect(other?.processes).toEqual([{ pid: 200, command: processes[1]!.command }]);

    const unreadable = await runUpdatePreflight({
      version: "2.0.0",
      cachedLatest: "2.0.0",
      capability: npmGlobal,
      nodeOk: true,
      nodeUnsupportedReason: null,
      homeDir: "/home",
      signals: quietSignals(),
      readers: {
        readFreeBytes: async () => 9_000_000_000,
        readDatabaseBytes: () => 1_000,
        readProcessList: () => ({ ok: false }),
        installPaths: ["/pkg/stageflow"],
      },
    });
    expect(unreadable.status).toBe(200);
    if (unreadable.status !== 200) return;
    expect(unreadable.body.warnings.some((w) => w.code === "update_process_list_unreadable")).toBe(
      true,
    );
  });

  it("excludes the host pid and its descendants", () => {
    const processes = [
      { pid: 10, ppid: 1, command: "host" },
      { pid: 11, ppid: 10, command: "worker /pkg/stageflow" },
      { pid: 12, ppid: 11, command: "grandchild /pkg/stageflow" },
      { pid: 99, ppid: 1, command: "sf run /pkg/stageflow/dist/cli.js" },
    ];
    expect(
      otherInstallProcesses({ installPaths: ["/pkg/stageflow"], hostPid: 10, processes }).map((p) => p.pid),
    ).toEqual([99]);
  });

  it("finds processes started through the global bin link, not only the package dir", () => {
    const installPaths = installPathsFor({
      packageDir: "/usr/local/lib/node_modules/stageflow",
      globalPrefix: "/usr/local",
    });
    const processes = [
      { pid: 10, ppid: 1, command: "node /usr/local/bin/sf ui" },
      { pid: 20, ppid: 1, command: "node /usr/local/bin/sf mcp --port 4000" },
      { pid: 21, ppid: 1, command: "node /usr/local/bin/stageflow run --task t.yaml" },
      { pid: 30, ppid: 1, command: "node /usr/local/bin/sfx" },
      { pid: 31, ppid: 1, command: "node /usr/local/lib/node_modules/stageflow-other/cli.js" },
    ];
    expect(otherInstallProcesses({ installPaths, hostPid: 10, processes }).map((p) => p.pid)).toEqual([20, 21]);
  });
});
