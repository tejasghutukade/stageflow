import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { ownerSearchText } from "../src/artifacts/owners.js";
import { artifactSearchTagsText } from "../src/artifacts/search.js";
import { createRunStoreWithConnection } from "../src/runstore/createStore.js";
import { SqliteArtifactStore } from "../src/runstore/sqlite/artifactStore.js";
import { artifactRow, defineArtifactStoreConformance, type ArtifactSeed, type ArtifactStoreHarness } from "../src/conformance/artifactStoreConformance.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";

const closers: Array<{ close(): void }> = [];

afterEach(() => {
  for (const db of closers.splice(0)) db.close();
});

function seedSqlite(db: Database.Database, { owner, artifact, versions = [], snapshots = [], approvals = {} }: ArtifactSeed): void {
  db.prepare(
    `INSERT INTO artifacts (
       owner_scope, key, owner_kind, owner_pipeline, owner_stage, owner_agent, project_root_id, id, title, description,
       tags_json, summary, kind, origin, current_version, source_run_id, source_stage_id, source_attempt,
       source_session_id, hidden, scope, expires_at, status, expired_at, expired_reason, created_at, updated_at,
       deleted_at, live_status, last_refreshed_at, last_error_code
     ) VALUES (
       @owner_scope, @key, @owner_kind, @owner_pipeline, @owner_stage, @owner_agent, @project_root_id, @id, @title, @description,
       @tags_json, @summary, @kind, @origin, @current_version, @source_run_id, @source_stage_id, @source_attempt,
       @source_session_id, @hidden, @scope, @expires_at, @status, @expired_at, @expired_reason, @created_at, @updated_at,
       @deleted_at, @live_status, @last_refreshed_at, @last_error_code
     )`,
  ).run({ ...artifact, owner_scope: owner.id });
  for (const version of versions) {
    db.prepare(
      `INSERT INTO artifact_versions (
         owner_scope, key, version, storage, relative_path, content_hash, content_type, size_bytes, manifest_json,
         source_run_id, source_stage_id, source_attempt, created_at, pinned
       ) VALUES (
         @owner_scope, @key, @version, @storage, @relative_path, @content_hash, @content_type, @size_bytes, @manifest_json,
         @source_run_id, @source_stage_id, @source_attempt, @created_at, @pinned
       )`,
    ).run({ ...version, key: artifact.key, owner_scope: owner.id, pinned: version.pinned ? 1 : 0 });
  }
  for (const snapshot of snapshots) {
    db.prepare(
      `INSERT INTO artifact_snapshots (
         owner_scope, artifact_key, binding_id, args_hash, value_json, fetched_at, duration_ms, status, error_code
       ) VALUES (
         @owner_scope, @artifact_key, @binding_id, @args_hash, @value_json, @fetched_at, @duration_ms, @status, @error_code
       )`,
    ).run({ ...snapshot, artifact_key: artifact.key, owner_scope: owner.id });
  }
  for (const [hash, approvedAt] of Object.entries(approvals)) {
    db.prepare(
      `INSERT INTO artifact_origin_approvals (owner_scope, artifact_key, origins_hash, origins_json, approved_at, approved_by)
       VALUES (?, ?, ?, '{}', ?, 'console')`,
    ).run(owner.id, artifact.key, hash, approvedAt);
  }
  // The search index holds only visible, available artifacts, as the publish path leaves it.
  if (artifact.hidden === 0 && artifact.deleted_at === null && artifact.status === "available") {
    db.prepare(
      `INSERT INTO artifact_fts (title, description, tags, summary, owner, body, project_root_id, key, owner_scope)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
    ).run(
      artifact.title,
      artifact.description ?? "",
      artifactSearchTagsText(artifact.tags_json),
      artifact.summary ?? "",
      ownerSearchText(artifact),
      artifact.project_root_id,
      artifact.key,
      owner.id,
    );
  }
}

describe("artifact store", () => {
  defineArtifactStoreConformance("memory", (): ArtifactStoreHarness => {
    const evalSessions = new Set<string>();
    const store = new MemoryArtifactStore({ isEvalSession: (id) => evalSessions.has(id) });
    return {
      store,
      seed: ({ owner, artifact, versions, snapshots, approvals }) =>
        store.seedArtifact(owner, artifact, versions, { snapshots, approvals }),
      markEvalSession: (id) => void evalSessions.add(id),
    };
  });

  // A store whose writes are async: rows land only after a later tick, so an unawaited seed would fail.
  defineArtifactStoreConformance("memory, async seeding", (): ArtifactStoreHarness => {
    const evalSessions = new Set<string>();
    const store = new MemoryArtifactStore({ isEvalSession: (id) => evalSessions.has(id) });
    const later = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
    return {
      store,
      seed: async ({ owner, artifact, versions, snapshots, approvals }) => {
        await later();
        store.seedArtifact(owner, artifact, versions, { snapshots, approvals });
      },
      markEvalSession: async (id) => {
        await later();
        evalSessions.add(id);
      },
    };
  });

  defineArtifactStoreConformance("sqlite", (): ArtifactStoreHarness => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-artifact-store-"));
    const { connection } = createRunStoreWithConnection({ rootDir: home, openerMode: "migrate" });
    closers.push(connection);
    return {
      store: new SqliteArtifactStore(connection),
      seed: (seed) => seedSqlite(connection, seed),
      markEvalSession: (id) => {
        connection
          .prepare(
            `INSERT INTO agent_sessions (session_id, project_key, agent_id, revision, backend, status, source, created_at, updated_at)
             VALUES (?, 'proj', 'helper', 1, 'pi', 'open', 'eval', '2026-10-15T12:00:00.000Z', '2026-10-15T12:00:00.000Z')`,
          )
          .run(id);
      },
    };
  });

  it("repairs one owner's search queue without touching another's", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-artifact-reindex-"));
    const { connection } = createRunStoreWithConnection({ rootDir: home, openerMode: "migrate" });
    closers.push(connection);
    const store = new SqliteArtifactStore(connection);
    const other = ownerScope("other");
    seedSqlite(connection, { owner: LOCAL_OWNER, artifact: artifactRow("shared", "doc", { title: "mine repairword" }) });
    seedSqlite(connection, { owner: other, artifact: artifactRow("shared", "doc", { title: "theirs repairword" }) });
    connection.exec(`DELETE FROM artifact_fts`);
    connection
      .prepare(`INSERT INTO artifact_search_dirty (owner_scope, key) VALUES ('local', 'shared'), ('other', 'shared')`)
      .run();
    const titles = async (owner: typeof LOCAL_OWNER) =>
      (await store.search(owner, { text: "repairword", limit: 10, offset: 0 })).rows.map((row) => row.title);
    expect(await titles(other)).toEqual([]);

    expect(await store.reindexDirty(other)).toBe(1);
    expect(await titles(other)).toEqual(["theirs repairword"]);
    expect(await titles(LOCAL_OWNER)).toEqual([]);
    expect(await store.countPendingSearch(other)).toBe(0);
    expect(await store.countPendingSearch(LOCAL_OWNER)).toBe(1);

    expect(await store.reindexDirty(LOCAL_OWNER)).toBe(1);
    expect(await titles(LOCAL_OWNER)).toEqual(["mine repairword"]);
    expect(await titles(other)).toEqual(["theirs repairword"]);
    expect(await store.countPendingSearch(LOCAL_OWNER)).toBe(0);
  });

  it("records the owner scope on every artifact table", () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-artifact-owner-"));
    const { connection } = createRunStoreWithConnection({ rootDir: home, openerMode: "migrate" });
    closers.push(connection);
    for (const table of [
      "artifacts",
      "artifact_versions",
      "artifact_snapshots",
      "artifact_attempt_publishes",
      "artifact_origin_approvals",
      "artifact_search_dirty",
      "artifact_search_meta",
    ]) {
      const columns = connection.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; dflt_value: string | null }>;
      const column = columns.find((item) => item.name === "owner_scope");
      expect(column, table).toBeDefined();
      expect(column?.dflt_value, table).toBe("'local'");
    }
  });
});
