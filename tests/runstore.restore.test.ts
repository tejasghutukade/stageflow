import { describe, expect, it } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import http from "node:http";
import path from "node:path";
import Database from "better-sqlite3";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createBackup } from "../src/runstore/backup.js";
import { createRunStoreWithConnection } from "../src/runstore/createStore.js";
import { storeRootFor } from "../src/runstore/paths.js";

const CREDENTIAL_HOME_ENV = "STAGEFLOW_CREDENTIAL_HOME";

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
import {
  assertHostDownForRestore,
  applyPendingRestoreAtBoot,
  applyRestoreArchive,
  RestoreError,
  restoreAppliedPath,
  restoreFailedPath,
  stageRestoreForBoot,
  withExclusiveStoreLock,
} from "../src/runstore/restore.js";
import { CURRENT_SCHEMA_VERSION } from "../src/runstore/sqlite/migrations/index.js";

describe("restore", () => {
  it("refuses when host live probe returns up", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-live-"));
    const { store } = createRunStoreWithConnection({
      rootDir: root,
      openerMode: "migrate",
    });
    const home = storeRootFor(root);
    const backup = await createBackup({
      store,
      homeDir: home,
      dbOnly: true,
      outPath: path.join(home, "backups", "x.db"),
    });
    await store.close();

    await expect(
      applyRestoreArchive({ artifactOwner: LOCAL_OWNER, archivePath: backup.path,
        homeDir: home,
        probe: async () => "up",
      }),
    ).rejects.toMatchObject({ code: "restore_host_live" });
  });

  it("refuses while a Host on another port holds the data directory lock", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-locked-"));
    const { store } = createRunStoreWithConnection({ rootDir: root, openerMode: "migrate" });
    const home = storeRootFor(root);
    const backup = await createBackup({ store, homeDir: home, dbOnly: true, outPath: path.join(home, "backups", "x.db") });
    await store.close();
    const stub = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "live", service: "stageflow" }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const address = stub.address() as { port: number };
    writeFileSync(
      path.join(home, "host.lock"),
      JSON.stringify({ pid: process.ppid, hostname: os.hostname(), startedAt: new Date().toISOString(), url: `http://127.0.0.1:${address.port}` }),
    );
    try {
      await expect(
        applyRestoreArchive({ artifactOwner: LOCAL_OWNER, archivePath: backup.path, homeDir: home, probe: async () => "unreachable" }),
      ).rejects.toMatchObject({ code: "restore_host_live" });
      expect(existsSync(path.join(home, "host.lock"))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  });

  it("refuses restore for every probe result except unreachable", async () => {
    for (const result of ["up", "old_stageflow", "foreign", "other_home", "unhealthy"] as const) {
      await expect(assertHostDownForRestore({ probe: async () => result })).rejects.toMatchObject({
        code: "restore_host_live",
      });
    }
    await expect(assertHostDownForRestore({ probe: async () => "unreachable" })).resolves.toBeUndefined();
  });

  it("moves previous store aside and restores without sidecars", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-ok-"));
    const first = createRunStoreWithConnection({
      rootDir: root,
      openerMode: "migrate",
    });
    const home = storeRootFor(root);
    first.connection.exec(
      "CREATE TABLE IF NOT EXISTS restore_probe (id INTEGER PRIMARY KEY, v TEXT)",
    );
    first.connection
      .prepare("INSERT INTO restore_probe (id, v) VALUES (1, 'orig')")
      .run();
    const backup = await createBackup({
      store: first.store,
      homeDir: home,
      dbOnly: true,
      outPath: path.join(home, "backups", "snap.db"),
    });
    await first.store.close();

    writeFileSync(path.join(home, "state.db-wal"), "stale");
    writeFileSync(path.join(home, "state.db-shm"), "stale");

    const result = await applyRestoreArchive({ artifactOwner: LOCAL_OWNER, archivePath: backup.path,
      homeDir: home,
      probe: async () => "unreachable",
    });
    expect(result.schema_version).toBe(CURRENT_SCHEMA_VERSION);
    expect(existsSync(path.join(home, "state.db-wal"))).toBe(false);
    expect(existsSync(path.join(home, "state.db-shm"))).toBe(false);
    const aside = readdirSync(home).filter((n) =>
      n.startsWith("state.db.pre-restore-"),
    );
    expect(aside.length).toBeGreaterThan(0);

    const db = new Database(path.join(home, "state.db"), { readonly: true });
    const row = db
      .prepare("SELECT v FROM restore_probe WHERE id = 1")
      .get() as { v: string };
    expect(row.v).toBe("orig");
    db.close();
  });

  it("exclusive lock refuses when another connection is busy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-busy-"));
    const { store, connection } = createRunStoreWithConnection({
      rootDir: root,
      openerMode: "migrate",
    });
    const home = storeRootFor(root);
    connection.prepare("BEGIN EXCLUSIVE").run();
    expect(() => withExclusiveStoreLock(home, () => undefined)).toThrow(
      RestoreError,
    );
    connection.exec("ROLLBACK");
    await store.close();
  });

  it("boot apply succeeds once; two failures write restore.failed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-boot-"));
    const { store } = createRunStoreWithConnection({
      rootDir: root,
      openerMode: "migrate",
    });
    const home = storeRootFor(root);
    const backup = await createBackup({
      store,
      homeDir: home,
      dbOnly: true,
      outPath: path.join(home, "backups", "boot.db"),
    });
    await store.close();

    const staged = await stageRestoreForBoot({ archivePath: backup.path, homeDir: home });
    expect(existsSync(staged.stagedPath)).toBe(true);
    const applied = await applyPendingRestoreAtBoot(home, LOCAL_OWNER);
    expect(applied.status).toBe("applied");
    expect(existsSync(staged.stagedPath)).toBe(false);

    unlinkSync(restoreAppliedPath(home));
    mkdirSync(path.join(home, "restore-pending"), { recursive: true });
    writeFileSync(
      path.join(home, "restore-pending", "marker.json"),
      JSON.stringify({
        archive: "missing.db",
        attempts: 0,
        staged_at: new Date().toISOString(),
      }),
    );

    const fail1 = await applyPendingRestoreAtBoot(home, LOCAL_OWNER);
    expect(fail1.status).toBe("failed");
    if (fail1.status === "failed") expect(fail1.attempts).toBe(1);

    const fail2 = await applyPendingRestoreAtBoot(home, LOCAL_OWNER);
    expect(fail2.status).toBe("failed");
    expect(existsSync(restoreFailedPath(home))).toBe(true);

    const blocked = await applyPendingRestoreAtBoot(home, LOCAL_OWNER);
    expect(blocked.status).toBe("blocked");
  });

  it("stageRestoreForBoot rejects a corrupt gzip archive with restore_invalid_archive and stages nothing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-corrupt-"));
    const home = storeRootFor(root);
    mkdirSync(home, { recursive: true });
    const archivePath = path.join(home, "corrupt.tar.gz");
    writeFileSync(archivePath, "not a gzip archive");
    await expect(stageRestoreForBoot({ archivePath, homeDir: home })).rejects.toMatchObject({
      code: "restore_invalid_archive",
    });
    expect(existsSync(path.join(home, "restore-pending"))).toBe(false);
  });

  it("restoring a process archive leaves the operator auth file unchanged and restores settings", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-process-"));
    const creds = await mkdtemp(path.join(tmpdir(), "sf-restore-operator-"));
    const prevHome = process.env.STAGEFLOW_HOME;
    const prevCreds = process.env[CREDENTIAL_HOME_ENV];
    const { store } = createRunStoreWithConnection({
      rootDir: root,
      openerMode: "migrate",
    });
    const home = storeRootFor(root);
    const archivedAuth = '{"archived":"old"}\n';
    const operatorAuth = '{"operator":"keep"}\n';
    const archivedSettings = '{"from":"archive"}\n';
    mkdirSync(path.join(home, "agent"), { recursive: true });
    writeFileSync(path.join(home, "agent", "auth.json"), archivedAuth, {
      mode: 0o600,
    });
    writeFileSync(path.join(home, "settings.json"), archivedSettings);

    try {
      process.env.STAGEFLOW_HOME = home;
      process.env[CREDENTIAL_HOME_ENV] = home;
      resetGlobalStageflowHomeForTests();

      const backup = await createBackup({
        store,
        homeDir: home,
        outPath: path.join(home, "backups", "process-old.tar.gz"),
      });
      await store.close();

      process.env.STAGEFLOW_HOME = home;
      process.env[CREDENTIAL_HOME_ENV] = creds;
      resetGlobalStageflowHomeForTests();

      mkdirSync(path.join(creds, "agent"), { recursive: true });
      writeFileSync(path.join(creds, "agent", "auth.json"), operatorAuth, {
        mode: 0o600,
      });
      writeFileSync(path.join(home, "agent", "auth.json"), "{}\n", {
        mode: 0o600,
      });
      writeFileSync(path.join(home, "settings.json"), '{"from":"live"}\n');

      await applyRestoreArchive({ artifactOwner: LOCAL_OWNER, archivePath: backup.path,
        homeDir: home,
        probe: async () => "unreachable",
      });

      expect(readFileSync(path.join(creds, "agent", "auth.json"), "utf8")).toBe(
        operatorAuth,
      );
      expect(readFileSync(path.join(home, "agent", "auth.json"), "utf8")).toBe(
        "{}\n",
      );
      expect(readFileSync(path.join(home, "settings.json"), "utf8")).toBe(
        archivedSettings,
      );
    } finally {
      restoreEnv("STAGEFLOW_HOME", prevHome);
      restoreEnv(CREDENTIAL_HOME_ENV, prevCreds);
      resetGlobalStageflowHomeForTests();
      await rm(creds, { recursive: true, force: true });
    }
  });

  it("restores a usable auth file onto the credential root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-restore-cred-root-"));
    const prevHome = process.env.STAGEFLOW_HOME;
    const prevCreds = process.env[CREDENTIAL_HOME_ENV];
    const { store } = createRunStoreWithConnection({
      rootDir: root,
      openerMode: "migrate",
    });
    const home = storeRootFor(root);
    const archivedAuth = '{"archived":"usable"}\n';
    const archivedSettings = '{"from":"archive"}\n';
    mkdirSync(path.join(home, "agent"), { recursive: true });
    writeFileSync(path.join(home, "agent", "auth.json"), archivedAuth, {
      mode: 0o600,
    });
    writeFileSync(path.join(home, "settings.json"), archivedSettings);

    try {
      process.env.STAGEFLOW_HOME = home;
      process.env[CREDENTIAL_HOME_ENV] = home;
      resetGlobalStageflowHomeForTests();

      const backup = await createBackup({
        store,
        homeDir: home,
        outPath: path.join(home, "backups", "cred-root.tar.gz"),
      });
      await store.close();
      writeFileSync(path.join(home, "agent", "auth.json"), '{"replaced":true}\n', {
        mode: 0o600,
      });
      writeFileSync(path.join(home, "settings.json"), '{"from":"live"}\n');

      await applyRestoreArchive({ artifactOwner: LOCAL_OWNER, archivePath: backup.path,
        homeDir: home,
        probe: async () => "unreachable",
      });

      expect(readFileSync(path.join(home, "agent", "auth.json"), "utf8")).toBe(
        archivedAuth,
      );
      expect(readFileSync(path.join(home, "settings.json"), "utf8")).toBe(
        archivedSettings,
      );
    } finally {
      restoreEnv("STAGEFLOW_HOME", prevHome);
      restoreEnv(CREDENTIAL_HOME_ENV, prevCreds);
      resetGlobalStageflowHomeForTests();
    }
  });
});
