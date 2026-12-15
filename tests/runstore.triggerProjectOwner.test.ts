import Database from "better-sqlite3";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { storeRootFor } from "../src/runstore/paths.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";

const OTHER = ownerScope("tenant-b");
const AT = "2026-01-01T00:00:00.000Z";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A store at schema 44 (0.73.37) holding a trigger with a fire and adapter state, a project, and two owners' runs with dispatch and submission keys. */
async function storeAt44(): Promise<{ root: string; dbPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-migration-045-"));
  dirs.push(root);
  await mkdir(storeRootFor(root), { recursive: true });
  const dbPath = path.join(storeRootFor(root), "state.db");
  const db = new Database(dbPath);
  applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((m) => m.version <= 44) });
  db.prepare(
    `INSERT INTO triggers (id, definition_ref, enabled, last_fired_at, last_run_id, created_at, updated_at, next_run_at)
     VALUES ('proj::nightly', 'nightly.trigger.yaml', 1, ?, 'run-local', ?, ?, '2030-01-01T00:00:00.000Z')`,
  ).run(AT, AT, AT);
  db.prepare(`INSERT INTO trigger_fires (trigger_id, run_id, fired_at) VALUES ('proj::nightly', 'run-local', ?)`).run(AT);
  db.prepare(`INSERT INTO trigger_adapter_state (trigger_id, key, value, updated_at) VALUES ('proj::nightly', 'cursor', '42', ?)`).run(AT);
  db.prepare(`INSERT INTO projects (project_root, created_at) VALUES ('/work/proj', ?)`).run(AT);
  for (const [runId, owner, key] of [
    ["run-local", "local", "sub-local"],
    ["run-tenant", "tenant-b", "sub-tenant"],
  ] as const) {
    db.prepare(
      `INSERT INTO runs (run_id, pipeline_id, task_yaml, status, created_at, updated_at, owner_scope, dispatch_key)
       VALUES (?, 'p', 'id: t', 'succeeded', ?, ?, ?, ?)`,
    ).run(runId, AT, AT, owner, `dk-${runId}`);
    db.prepare(`INSERT INTO run_submissions (submission_key, request_hash, run_id) VALUES (?, 'h', ?)`).run(key, runId);
  }
  db.close();
  return { root, dbPath };
}

describe("migration 045 (trigger, project, submission and dispatch-key owner)", () => {
  it("keeps every existing row, gives triggers and projects the local owner and submissions their run's owner", async () => {
    const { root, dbPath } = await storeAt44();
    const store = createRunStore({ rootDir: root, kind: "sqlite" });
    try {
      expect(await store.listTriggers(LOCAL_OWNER)).toEqual([
        expect.objectContaining({ id: "proj::nightly", definition_ref: "nightly.trigger.yaml", last_run_id: "run-local", next_run_at: "2030-01-01T00:00:00.000Z" }),
      ]);
      expect(await store.listTriggers(OTHER)).toEqual([]);
      expect((await store.listTriggerFires(LOCAL_OWNER, "proj::nightly", 10)).map((fire) => fire.run_id)).toEqual(["run-local"]);
      expect(await store.listTriggerFires(OTHER, "proj::nightly", 10)).toEqual([]);
      expect(await store.getTriggerAdapterState(LOCAL_OWNER, "proj::nightly", "cursor")).toBe("42");
      expect(await store.getTriggerAdapterState(OTHER, "proj::nightly", "cursor")).toBeNull();
      expect(await store.listRegisteredProjects(LOCAL_OWNER)).toEqual(["/work/proj"]);
      expect(await store.listRegisteredProjects(OTHER)).toEqual([]);

      expect(await store.getRunBySubmission(LOCAL_OWNER, "sub-local")).toMatchObject({ runId: "run-local" });
      expect(await store.getRunBySubmission(OTHER, "sub-tenant")).toMatchObject({ runId: "run-tenant" });
      expect(await store.getRunBySubmission(LOCAL_OWNER, "sub-tenant")).toBeNull();
      expect(await store.findRunByDispatchKey?.(OTHER, "dk-run-tenant")).toMatchObject({ runId: "run-tenant" });
      expect(await store.findRunByDispatchKey?.(LOCAL_OWNER, "dk-run-tenant")).toBeUndefined();

      // The same trigger id is now free for another owner.
      await store.upsertTrigger(OTHER, { id: "proj::nightly", definitionRef: "theirs.trigger.yaml", enabled: true });
      expect((await store.getTrigger(LOCAL_OWNER, "proj::nightly"))?.definition_ref).toBe("nightly.trigger.yaml");
    } finally {
      await store.close();
    }

    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(45);
      const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('runs', 'trigger_fires')`).all() as Array<{ name: string }>).map((row) => row.name);
      expect(indexes).toContain("idx_runs_owner_dispatch_key");
      expect(indexes).toContain("trigger_fires_owner_trigger_fired");
      expect(indexes).not.toContain("idx_runs_dispatch_key");
      expect(indexes).not.toContain("trigger_fires_trigger_fired");
      const rebuilt = ["triggers_owner", "trigger_adapter_state_owner", "projects_owner", "run_submissions_owner"];
      expect(db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${rebuilt.map(() => "?").join(", ")})`).all(...rebuilt)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
