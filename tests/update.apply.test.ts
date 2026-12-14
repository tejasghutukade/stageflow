import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, beforeEach } from "vitest";
import { resetTelemetryEnvSnapshotForTests, setTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { AgentChatController } from "../src/agents/chatTurn.js";
import { EvalRunManager } from "../src/evals/manager.js";
import { PACKAGE_VERSION } from "../src/package-meta.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStoreWithConnection } from "../src/runstore/createStore.js";
import { applyRestoreArchive } from "../src/runstore/restore.js";
import type { RunStore } from "../src/runstore/port.js";
import { resetHostWorkGateForTests } from "../src/runtime/hostWorkGate.js";
import { RunManager } from "../src/runtime/runManager.js";
import type { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { fireTrigger } from "../src/runtime/triggerRunner.js";
import { RecordingUpdateExecutor } from "../src/update/executor.js";
import { readLatestUpdateJournal, updateLockExists } from "../src/update/journal.js";
import { drainFromRunManager, type UpdateDrain } from "../src/update/runManagerDrain.js";
import { UpdateService } from "../src/update/updateService.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const SENTINEL = "sf-update-sentinel-9f3c1a7b";
const IDENTITY_SECRET = "IDENTITY-SECRET-77aa";
const AUTH_SECRET = "AUTH-SENTINEL-77aa";
const ARTIFACT_SECRET = "ARTIFACT-SENTINEL-77aa";
const LATEST = "9.9.9";

const autoInstall: InstallDescriptor = {
  method: "npm-global",
  capability: { kind: "auto" },
  packageDir: "/sf-update-probe/stageflow",
  globalPrefix: "/sf-update-probe",
};

const notifyInstall: InstallDescriptor = {
  method: "unknown",
  capability: { kind: "notify", reason: "not_global_install" },
  packageDir: null,
  globalPrefix: null,
};

afterEach(() => {
  resetHostWorkGateForTests();
  delete process.env.SF_UPDATE_SENTINEL;
});

function packumentFetch(): typeof fetch {
  const packument = {
    name: "stageflow",
    "dist-tags": { latest: LATEST },
    versions: { [LATEST]: { engines: { node: ">=20" } }, [PACKAGE_VERSION]: { engines: { node: ">=20" } } },
  };
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = url.startsWith("https://api.github.com/") ? [] : packument;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function quietPreflight(service: UpdateService, evalRunsBusy: () => boolean = () => false) {
  service.configurePreflight({
    signals: {
      activeStageCount: () => 0,
      evalRunsBusy,
      agentTurnsInFlight: () => 0,
      authorTurnsInFlight: () => 0,
      updateInProgress: () => service.isUpdateInProgress(),
      hitlGatesWaitingCount: async () => 0,
      triggersDueSoonCount: async () => 0,
      inboundChannelsOrPublicChat: async () => false,
    },
    readers: {
      readFreeBytes: async () => 50_000_000_000,
      readDatabaseBytes: () => 4096,
      readProcessList: () => ({ ok: true, processes: [] }),
    },
  });
}

async function readyService(options: {
  homeDir: string;
  executor: RecordingUpdateExecutor;
  drain: UpdateDrain;
  store: RunStore;
  launchMode?: "attached" | "detached";
  probe?: () => InstallDescriptor;
  drainDeadlineMs?: number;
  pollMs?: number;
  evalRunsBusy?: () => boolean;
}): Promise<UpdateService> {
  const service = new UpdateService({
    homeDir: options.homeDir,
    env: { STAGEFLOW_NPM_REGISTRY: "https://registry.example.test", SF_UPDATE_SENTINEL: SENTINEL },
    fetch: packumentFetch(),
    probe: options.probe ?? (() => autoInstall),
    skipSchedule: true,
    executor: options.executor,
    launch: { argv: ["node", "sf", "ui"], cwd: "/operator/cwd", mode: options.launchMode ?? "attached" },
    ...(options.drainDeadlineMs !== undefined ? { drainDeadlineMs: options.drainDeadlineMs } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
  });
  quietPreflight(service, options.evalRunsBusy);
  service.configureApply({ drain: options.drain, store: options.store });
  await service.checkNow({ force: true });
  return service;
}

async function settle(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for apply");
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

const inlineRun = {
  owner: LOCAL_OWNER,
  task: { id: "t", goal: "g" },
  pipeline: {
    id: "p",
    stages: [{
      id: "s",
      system_prompt: "hi",
      model: "anthropic/claude-sonnet-4-5",
      io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } },
    }],
  },
};


// The update check is off in CI; pin the snapshot so these tests do not depend on the runner's CI variable.
beforeEach(() => setTelemetryEnvSnapshotForTests({}));
afterEach(() => resetTelemetryEnvSnapshotForTests());

describe("update apply", () => {
  it("refuses a mismatched confirm, a replayed version, a non-auto install, and a preflight blocker", async () => {
    await withIsolatedHome(async () => {
      const homeDir = globalStageflowHome();
      const opened = createRunStoreWithConnection({ rootDir: homeDir, openerMode: "migrate" });
      const drain: UpdateDrain = { pause() {}, resume() {}, activeStageCount: () => 0 };
      const service = await readyService({
        homeDir,
        executor: new RecordingUpdateExecutor(),
        drain,
        store: opened.store,
      });
      try {
        const mismatch = await service.apply({ version: LATEST, confirm: "0.0.1" });
        expect(mismatch.status).toBe(409);
        if (mismatch.status !== 202) expect(mismatch.body.code).toBe("update_version_mismatch");

        const replay = await service.apply({ version: "1.2.3", confirm: "1.2.3" });
        expect(replay.status).toBe(409);
        if (replay.status !== 202) expect(replay.body.code).toBe("update_version_mismatch");

        const missing = await service.apply({});
        expect(missing.status).toBe(400);
        if (missing.status !== 202) expect(missing.body.code).toBe("update_version_mismatch");

        service.configurePreflight({
          signals: {
            activeStageCount: () => 0,
            evalRunsBusy: () => true,
            agentTurnsInFlight: () => 0,
            authorTurnsInFlight: () => 0,
            updateInProgress: () => false,
            hitlGatesWaitingCount: async () => 0,
            triggersDueSoonCount: async () => 0,
            inboundChannelsOrPublicChat: async () => false,
          },
          readers: {
            readFreeBytes: async () => 50_000_000_000,
            readDatabaseBytes: () => 4096,
            readProcessList: () => ({ ok: true, processes: [] }),
          },
        });
        const blocked = await service.apply({ version: LATEST, confirm: LATEST });
        expect(blocked.status).toBe(412);
        if (blocked.status === 412) {
          expect((blocked.body.blockers as Array<{ code: string }>).map((item) => item.code)).toContain("update_eval_running");
        }
      } finally {
        service.dispose();
        await opened.store.close();
      }

      const commandOnly = await readyService({
        homeDir,
        executor: new RecordingUpdateExecutor(),
        drain,
        store: createRunStoreWithConnection({ rootDir: homeDir, openerMode: "migrate" }).store,
        probe: () => notifyInstall,
      });
      try {
        const refused = await commandOnly.apply({ version: LATEST, confirm: LATEST });
        expect(refused.status).toBe(403);
        if (refused.status !== 202) expect(refused.body.code).toBe("update_not_allowed");
      } finally {
        commandOnly.dispose();
      }
    });
  });

  it("backs up migrated databases without credentials and hands off a detached launch spec", async () => {
    await withIsolatedHome(async () => {
      process.env.SF_UPDATE_SENTINEL = SENTINEL;
      const homeDir = globalStageflowHome();
      mkdirSync(path.join(homeDir, "identity"), { recursive: true, mode: 0o700 });
      mkdirSync(path.join(homeDir, "agent"), { recursive: true });
      mkdirSync(path.join(homeDir, "artifacts", "ab", "v1"), { recursive: true });
      writeFileSync(path.join(homeDir, "settings.json"), `${JSON.stringify({ marker: "settings-keep" })}\n`);
      writeFileSync(path.join(homeDir, "agent", "auth.json"), JSON.stringify({ token: AUTH_SECRET }));
      writeFileSync(path.join(homeDir, "channel-secrets.json"), JSON.stringify({ key: AUTH_SECRET }));
      writeFileSync(path.join(homeDir, "artifacts", "ab", "v1", "body"), ARTIFACT_SECRET);
      const identity = new Database(path.join(homeDir, "identity", "consumer-identity.db"));
      identity.exec(`
        CREATE TABLE identity_workspace (id TEXT PRIMARY KEY);
        CREATE TABLE identity_connections (
          workspace TEXT NOT NULL, id TEXT NOT NULL, config TEXT NOT NULL, secret TEXT, active INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY(workspace, id));
        INSERT INTO identity_workspace (id) VALUES ('ws');
        INSERT INTO identity_connections (workspace, id, config, secret, active)
          VALUES ('ws', 'c1', '{"name":"keep-person"}', '${IDENTITY_SECRET}', 1);
      `);
      identity.close();

      const { store, connection } = createRunStoreWithConnection({ rootDir: homeDir, openerMode: "migrate" });
      connection.exec("CREATE TABLE update_probe (note TEXT)");
      connection.prepare("INSERT INTO update_probe (note) VALUES (?)").run("state-marker");
      const executor = new RecordingUpdateExecutor();
      const service = await readyService({
        homeDir,
        executor,
        drain: { pause() {}, resume() {}, activeStageCount: () => 0 },
        store,
        launchMode: "detached",
      });
      try {
        const result = await service.apply({ version: LATEST, confirm: LATEST });
        expect(result.status).toBe(202);
        await settle(() => executor.calls.length === 1);
        expect(executor.calls[0]?.launch).toEqual({
          argv: ["node", "sf", "ui"],
          cwd: "/operator/cwd",
          mode: "detached",
        });
        expect(JSON.stringify(executor.calls[0])).not.toContain(SENTINEL);

        const journal = readLatestUpdateJournal(homeDir);
        expect(journal?.step).toBe("handing_off");
        expect(journal?.launch.mode).toBe("detached");
        expect(updateLockExists(homeDir)).toBe(true);
        const files = [path.join(homeDir, "update.lock"), ...listFiles(path.join(homeDir, "updates"))];
        for (const file of files) {
          expect(readFileSync(file).includes(Buffer.from(SENTINEL))).toBe(false);
        }

        const raw = gunzipSync(readFileSync(journal!.backupPath!));
        expect(raw.includes(Buffer.from(AUTH_SECRET))).toBe(false);
        expect(raw.includes(Buffer.from(IDENTITY_SECRET))).toBe(true);
        expect(raw.includes(Buffer.from(ARTIFACT_SECRET))).toBe(false);
        expect(raw.includes(Buffer.from(SENTINEL))).toBe(false);
        expect(raw.includes(Buffer.from("state-marker"))).toBe(true);
        expect(raw.includes(Buffer.from("keep-person"))).toBe(true);
        expect(raw.includes(Buffer.from("settings-keep"))).toBe(true);

        const restored = await mkdtemp(path.join(tmpdir(), "sf-update-restore-"));
        await applyRestoreArchive({ artifactOwner: LOCAL_OWNER, archivePath: journal!.backupPath!,
          homeDir: restored,
          probe: async () => "unreachable",
        });
        const restoredState = new Database(path.join(restored, "state.db"), { readonly: true });
        const note = restoredState.prepare("SELECT note FROM update_probe").get() as { note: string };
        restoredState.close();
        expect(note.note).toBe("state-marker");
        const restoredIdentity = new Database(path.join(restored, "identity", "consumer-identity.db"), { readonly: true });
        const person = restoredIdentity.prepare("SELECT config, secret FROM identity_connections").get() as {
          config: string;
          secret: string | null;
        };
        restoredIdentity.close();
        expect(person.config).toContain("keep-person");
        expect(person.secret).toBe(IDENTITY_SECRET);
        expect(readFileSync(path.join(restored, "settings.json"), "utf8")).toContain("settings-keep");
      } finally {
        service.dispose();
        await store.close();
      }
    });
  });

  it("waits until active stages finish and never signals them", async () => {
    await withIsolatedHome(async () => {
      const homeDir = globalStageflowHome();
      const { store } = createRunStoreWithConnection({ rootDir: homeDir, openerMode: "migrate" });
      const signals: string[] = [];
      let active = 1;
      const launcher = {
        activeCount: () => active,
        getActiveStageProcesses: () => (active > 0 ? [{ runId: "run-1", stageId: "stage-1", startedAt: "t" }] : []),
        signalAllActive: (signal: string) => {
          signals.push(signal);
        },
      } as unknown as StageProcessLauncher;
      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent: scriptedFakeAgent([]),
        store,
        cwd: homeDir,
        projectRoot: homeDir,
        executionMode: "process",
        stageProcessLauncher: launcher,
      });
      const executor = new RecordingUpdateExecutor();
      const service = await readyService({
        homeDir,
        executor,
        drain: drainFromRunManager(manager),
        store,
        pollMs: 5,
      });
      try {
        const result = await service.apply({ version: LATEST, confirm: LATEST });
        expect(result.status).toBe(202);
        if (result.status === 202) expect(result.apply.step).toBe("draining");
        expect(signals).toEqual([]);
        active = 0;
        await settle(() => executor.calls.length === 1);
        expect(signals).toEqual([]);
        expect(executor.calls[0]?.launch.mode).toBe("attached");
      } finally {
        service.dispose();
        await store.close();
      }
    });
  });

  it("refuses runs, triggers, agent turns, and evals during the drain, then accepts a run after cancel or timeout", async () => {
    await withIsolatedHome(async () => {
      const homeDir = globalStageflowHome();
      const { store } = createRunStoreWithConnection({ rootDir: homeDir, openerMode: "migrate" });
      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent: scriptedFakeAgent([
          { type: "emit", envelope: okEnvelope("after-cancel") },
          { type: "emit", envelope: okEnvelope("after-timeout") },
        ]),
        store,
        cwd: homeDir,
        projectRoot: homeDir,
        executionMode: "inprocess",
      });
      let active = 1;
      const drain: UpdateDrain = {
        pause: () => manager.pauseForUpdate(),
        resume: () => manager.resumeAfterUpdate(),
        activeStageCount: () => active,
      };
      const cancelService = await readyService({
        homeDir,
        executor: new RecordingUpdateExecutor(),
        drain,
        store,
        pollMs: 5,
      });
      try {
        const started = await cancelService.apply({ version: LATEST, confirm: LATEST });
        expect(started.status).toBe(202);
        if (started.status === 202) expect(started.apply.step).toBe("draining");
        const refused = await manager.startRun(inlineRun);
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.code).toBe("host_updating");
        const fired = await fireTrigger("anything", store, manager, { owner: LOCAL_OWNER });
        expect(fired.ok).toBe(false);
        if (!fired.ok) expect(fired.code).toBe("host_updating");
        await expect(new AgentChatController({} as never).send({} as never)).rejects.toMatchObject({
          code: "host_updating",
          status: 503,
        });
        await expect(
          new EvalRunManager({
            store: {} as never,
            stageRunner: {} as never,
            stageflowVersion: "0.0.0",
            workDirRoot: homeDir,
          }).start({} as never),
        ).rejects.toMatchObject({ code: "host_updating", status: 503 });

        const cancelled = await cancelService.cancelApply();
        expect(cancelled.status).toBe(200);
        if (cancelled.status === 200) expect(cancelled.lastOutcome).toMatchObject({ status: "cancelled", code: null, step: "draining" });
        expect(cancelService.getStatus().apply).toBeNull();
        const afterCancel = await manager.startRun(inlineRun);
        expect(afterCancel.ok).toBe(true);
        if (afterCancel.ok) await afterCancel.done;
      } finally {
        cancelService.dispose();
      }

      active = 1;
      const timeoutService = await readyService({
        homeDir,
        executor: new RecordingUpdateExecutor(),
        drain,
        store,
        drainDeadlineMs: 40,
        pollMs: 5,
      });
      try {
        const started = await timeoutService.apply({ version: LATEST, confirm: LATEST });
        expect(started.status).toBe(202);
        await settle(() => timeoutService.getStatus().lastOutcome?.code === "update_drain_timeout");
        expect(updateLockExists(homeDir)).toBe(false);
        const afterTimeout = await manager.startRun(inlineRun);
        expect(afterTimeout.ok).toBe(true);
        if (afterTimeout.ok) await afterTimeout.done;
      } finally {
        timeoutService.dispose();
        await store.close();
      }
    });
  });
});
