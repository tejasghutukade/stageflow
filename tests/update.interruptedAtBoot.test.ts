import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import { UPDATE_CACHE_FILE, UPDATE_LOCK_FILE } from "../src/update/constants.js";
import {
  readLatestUpdateJournal,
  readUpdateJournal,
  updateLockExists,
  viewsFromJournal,
  writeUpdateJournal,
  type UpdateJournal,
} from "../src/update/journal.js";
import { reconcileInterruptedUpdateAtBoot } from "../src/update/interruptedAtBoot.js";
import { recoveryInstructionsForInterruptedStep } from "../src/update/recovery.js";
import { writeUpdateCache, updateCachePath } from "../src/update/cache.js";
import { UpdateService } from "../src/update/updateService.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const npmGlobal: InstallDescriptor = {
  method: "npm-global",
  capability: { kind: "auto" },
  packageDir: "/pkg",
  globalPrefix: "/usr/local",
};

const launch = { argv: ["node", "sf", "ui"], cwd: "/tmp", mode: "detached" as const };

const NON_TERMINAL_STEPS = [
  "preparing",
  "draining",
  "backing_up",
  "handing_off",
  "installing",
  "verifying",
  "restarting",
  "health_check",
  "rolling_back",
] as const;

const TERMINAL_CASES: Array<{
  step: UpdateJournal["step"];
  outcome: UpdateJournal["outcome"];
}> = [
  { step: "cancelled", outcome: { status: "cancelled", code: null, step: "draining" } },
  { step: "failed", outcome: { status: "failed", code: "update_disk_low", step: "backing_up" } },
  { step: "succeeded", outcome: { status: "succeeded", code: null, step: "succeeded" } },
  { step: "rolled_back", outcome: { status: "rolled_back", code: "update_install_failed", step: "installing" } },
  { step: "failed_manual", outcome: { status: "failed_manual", code: "update_rollback_failed", step: "rolling_back" } },
];

function baseJournal(step: string, updaterPid: number | null): UpdateJournal {
  return {
    updateId: "upd_deadbeef",
    fromVersion: "1.0.0",
    toVersion: "2.0.0",
    installMethod: "npm-global",
    step: step as UpdateJournal["step"],
    launch,
    backupPath: "/home/.stageflow/updates/upd_deadbeef/backup.tar.gz",
    updaterPid,
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    outcome: null,
  };
}

describe("reconcileInterruptedUpdateAtBoot", () => {
  it.each(NON_TERMINAL_STEPS)("marks %s with dead pid as interrupted", async (step) => {
    await withIsolatedHome(async (home) => {
      const journal = baseJournal(step, 999_999);
      writeUpdateJournal(home, journal);
      writeFileSync(
        path.join(home, UPDATE_LOCK_FILE),
        `${JSON.stringify({ updateId: journal.updateId, pid: 999_999, startedAt: journal.startedAt })}\n`,
      );
      expect(updateLockExists(home)).toBe(true);

      reconcileInterruptedUpdateAtBoot(home, {
        now: () => 1_700_000_000_000,
        isPidAlive: () => false,
      });

      const stored = readUpdateJournal(home, journal.updateId);
      expect(stored?.step).toBe("interrupted");
      expect(stored?.outcome).toMatchObject({
        status: "interrupted",
        code: "update_interrupted",
        step,
      });
      expect(updateLockExists(home)).toBe(false);
      const view = viewsFromJournal(stored);
      expect(view.lastOutcome?.recoveryInstructions).toBe(
        recoveryInstructionsForInterruptedStep({
          reachedStep: step,
          fromVersion: "1.0.0",
          toVersion: "2.0.0",
          backupPath: journal.backupPath,
        }),
      );
    });
  });

  it("treats null updaterPid as dead at handing_off", async () => {
    await withIsolatedHome(async (home) => {
      writeUpdateJournal(home, baseJournal("handing_off", null));
      reconcileInterruptedUpdateAtBoot(home, { isPidAlive: () => false });
      const stored = readLatestUpdateJournal(home);
      expect(stored?.outcome?.step).toBe("handing_off");
    });
  });

  it.each(NON_TERMINAL_STEPS)("leaves %s with live pid in progress", async (step) => {
    await withIsolatedHome(async (home) => {
      writeUpdateJournal(home, baseJournal(step, 42_424));
      reconcileInterruptedUpdateAtBoot(home, {
        now: () => Date.parse("2026-01-01T00:30:00.000Z"),
        isPidAlive: () => true,
      });
      const stored = readLatestUpdateJournal(home);
      expect(stored?.step).toBe(step);
      expect(stored?.outcome).toBeNull();
      expect(viewsFromJournal(stored).apply?.step).toBe(step);
    });
  });

  it("treats a live pid as reused once the journal is older than any real update", async () => {
    await withIsolatedHome(async (home) => {
      writeUpdateJournal(home, baseJournal("health_check", 42_424));
      writeFileSync(
        path.join(home, UPDATE_LOCK_FILE),
        `${JSON.stringify({ updateId: "upd_deadbeef", pid: 42_424, startedAt: "2026-01-01T00:00:00.000Z" })}\n`,
      );
      reconcileInterruptedUpdateAtBoot(home, {
        now: () => Date.parse("2026-01-01T02:00:00.000Z"),
        isPidAlive: () => true,
      });
      const stored = readLatestUpdateJournal(home);
      expect(stored?.step).toBe("interrupted");
      expect(stored?.outcome?.step).toBe("health_check");
      expect(updateLockExists(home)).toBe(false);
    });
  });

  it("says nothing was installed when the update stopped at handing_off", () => {
    const text = recoveryInstructionsForInterruptedStep({
      reachedStep: "handing_off",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      backupPath: "/b.tar.gz",
    });
    expect(text).toContain("the running version was not changed");
    expect(text).not.toContain("npm install");
  });

  it.each(TERMINAL_CASES)("does not change terminal journal ($step)", async ({ step, outcome }) => {
    await withIsolatedHome(async (home) => {
      const journal: UpdateJournal = {
        ...baseJournal(step, 12_345),
        step,
        outcome,
      };
      writeUpdateJournal(home, journal);
      reconcileInterruptedUpdateAtBoot(home, { isPidAlive: () => false });
      const stored = readUpdateJournal(home, journal.updateId);
      expect(stored).toMatchObject(journal);
    });
  });

  it("boots UpdateService and exposes interrupted on status", async () => {
    await withIsolatedHome(async (home) => {
      writeUpdateJournal(home, baseJournal("installing", 888_888));
      const cacheStatus = {
        current: "1.0.0",
        latest: "2.0.0",
        available: true,
        kind: "minor" as const,
        skipped: false,
        installMethod: "npm-global" as const,
        capability: { kind: "auto" as const },
        nodeOk: true,
        enginesNode: ">=20",
        nodeUnsupportedReason: null,
        releases: [],
        checkedAt: "2026-01-01T00:00:00.000Z",
        lastCheckError: null,
        checksEnabled: true,
        checksDisabledReason: null,
        apply: null,
        lastOutcome: null,
      };
      writeUpdateCache(updateCachePath(home, UPDATE_CACHE_FILE), cacheStatus, "2099-01-01T00:00:00.000Z");

      const service = new UpdateService({
        homeDir: home,
        currentVersion: "1.0.0",
        probe: () => npmGlobal,
        skipSchedule: true,
        now: () => 1_700_000_000_000,
        isPidAlive: () => false,
      });

      try {
        const status = service.getStatus();
        expect(status.lastOutcome).toMatchObject({
          status: "interrupted",
          code: "update_interrupted",
          step: "installing",
        });
        expect(status.lastOutcome?.recoveryInstructions).toContain("npm install -g stageflow@2.0.0");
      } finally {
        service.dispose();
      }
    });
  });

  it("Host HTTP status reports live updater as in-progress apply", async () => {
    await withIsolatedHome(async (home) => {
      const dataHome = globalStageflowHome();
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000_000)"], {
        stdio: "ignore",
        detached: true,
      });
      const pid = child.pid!;
      writeUpdateJournal(dataHome, { ...baseJournal("installing", pid), updatedAt: new Date().toISOString() });

      const store = createRunStore({ rootDir: dataHome, openerMode: "migrate" });
      const tokens = loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: "c".repeat(32) });
      const started = await startMcpServer({
        agent: scriptedFakeAgent([]),
        cwd: home,
        rootDir: home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: tokens,
        updateProbe: () => npmGlobal,
        updateSkipSchedule: true,
      });
      try {
        const res = await fetch(`${started.url}/api/update`, {
          headers: { Authorization: `Bearer ${"c".repeat(32)}` },
        });
        const body = (await res.json()) as { apply?: { step: string }; lastOutcome?: unknown };
        expect(body.apply?.step).toBe("installing");
        expect(body.lastOutcome).toBeNull();
      } finally {
        try {
          process.kill(pid);
        } catch {
          /* ignore */
        }
        await new Promise<void>((resolve, reject) => {
          started.server.close((err) => (err ? reject(err) : resolve()));
        });
        await store.close();
      }
    });
  });
});