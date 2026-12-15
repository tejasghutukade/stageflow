import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createRunStore } from "../src/runstore/createStore.js";
import { storeRootFor } from "../src/runstore/paths.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("migration 039", () => {
  it("defaults engine to current for a run stored before the column existed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-migrate-039-"));
    roots.push(root);
    const storeRoot = storeRootFor(root);
    await mkdir(storeRoot, { recursive: true });
    const dbPath = path.join(storeRoot, "state.db");
    const db = new Database(dbPath);
    applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((migration) => migration.version <= 38) });
    expect(db.pragma("user_version", { simple: true })).toBe(38);
    const columns = db.prepare(`PRAGMA table_info(runs)`).all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "engine")).toBe(false);
    db.prepare(
      `INSERT INTO runs (run_id, pipeline_id, task_yaml, status, created_at, updated_at)
       VALUES ('run-38', 'pipe', 'id: sample\ngoal: keep\n', 'succeeded', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.close();

    const store = createRunStore({ rootDir: root });
    const meta = await store.readRunMeta(LOCAL_OWNER, "run-38");
    expect(meta.engine).toBe("current");
    expect(meta.ownerScope).toBe("local");
  });
});
