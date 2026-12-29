import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineEmailTriggerStoreConformance } from "../src/conformance/emailTriggerStoreConformance.js";
import { MemoryEmailTriggerStore } from "../src/email/memoryTriggerStore.js";
import { createHost } from "../src/host/index.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { openHostEmailTriggerStore, SqliteEmailTriggerStore } from "../src/runstore/sqlite/emailTriggerStore.js";

const opened: SqliteEmailTriggerStore[] = [];
afterAll(() => { for (const store of opened.splice(0)) store.close(); });

defineEmailTriggerStoreConformance("memory", () => new MemoryEmailTriggerStore());
defineEmailTriggerStoreConformance("sqlite", () => {
  const store = new SqliteEmailTriggerStore(":memory:", LOCAL_OWNER);
  opened.push(store);
  return store;
});

describe("Host default email trigger store", () => {
  const directories: string[] = [];
  afterAll(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
  function directory(): string {
    const created = mkdtempSync(path.join(tmpdir(), "sf-email-store-"));
    directories.push(created);
    return created;
  }

  it("copies a project's unowned database once for any home, keeping order, and leaves it in place", async () => {
    const home = directory();
    const project = directory();
    mkdirSync(path.join(project, ".stageflow"));
    const legacyFile = path.join(project, ".stageflow", "email-triggers.db");
    const legacy = new Database(legacyFile);
    legacy.pragma("journal_mode = WAL");
    legacy.exec(`
      CREATE TABLE rules (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE evaluations (event_id TEXT PRIMARY KEY, detected_at TEXT NOT NULL);
      CREATE TABLE dispatches (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE handled (key TEXT PRIMARY KEY);
      INSERT INTO rules VALUES ('rule', '{"triggerId":"rule"}');
      INSERT INTO evaluations VALUES ('event', '2026-01-01T00:00:00Z');
      INSERT INTO dispatches VALUES ('b', '{"dispatchKey":"b"}'), ('a', '{"dispatchKey":"a"}');
      INSERT INTO handled VALUES ('done');
    `);
    legacy.close();

    const tenant = ownerScope("tenant");
    const store = openHostEmailTriggerStore(home, project, tenant);
    opened.push(store);
    expect(await store.listRules(LOCAL_OWNER)).toEqual([]);
    expect(await store.listDispatches(LOCAL_OWNER)).toEqual([]);
    expect(await store.listRules(tenant)).toEqual([{ triggerId: "rule" }]);
    expect(await store.hasEvaluation(tenant, "event")).toBe(true);
    expect((await store.listDispatches(tenant)).map(value => value.dispatchKey)).toEqual(["b", "a"]);
    expect(await store.isHandled(tenant, "done")).toBe(true);
    await store.deleteRule(tenant, "rule");

    const again = openHostEmailTriggerStore(home, project, tenant);
    opened.push(again);
    expect(await again.listRules(tenant)).toEqual([]);
    expect(existsSync(legacyFile)).toBe(true);

    const moved = openHostEmailTriggerStore(directory(), project, tenant);
    opened.push(moved);
    expect(await moved.listRules(tenant)).toEqual([]);
    expect(await moved.listDispatches(tenant)).toEqual([]);
    expect(existsSync(path.join(home, "email-triggers"))).toBe(true);
  });

  it("keeps projects that share a home apart", async () => {
    const home = directory();
    const first = openHostEmailTriggerStore(home, directory(), LOCAL_OWNER);
    const second = openHostEmailTriggerStore(home, directory(), LOCAL_OWNER);
    opened.push(first, second);
    await first.addDispatches(LOCAL_OWNER, [{ dispatchKey: "a" } as never]);
    expect(await second.listDispatches(LOCAL_OWNER)).toEqual([]);
  });
});

describe("createHost stores.emailTriggers", () => {
  it("serves the email trigger API from the injected store", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "sf-email-host-"));
    const emailTriggers = new MemoryEmailTriggerStore();
    await emailTriggers.putRule(LOCAL_OWNER, { triggerId: "injected" } as never);
    const host = await createHost({ cwd, rootDir: cwd, stores: { emailTriggers }, listen: { port: 0 }, uiDistDir: path.join(cwd, "missing-ui") });
    try {
      expect(await (await fetch(`${host.url}/api/email/triggers`)).json()).toEqual({ triggers: [{ triggerId: "injected" }] });
    } finally {
      await host.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
