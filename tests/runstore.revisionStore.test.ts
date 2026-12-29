import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { applyPendingMigrations } from "../src/runstore/sqlite/migrations/index.js";
import { SqliteRevisionStore } from "../src/runstore/sqlite/revisionStore.js";
import { applySchemaThrough } from "./helpers/schemaAtVersion.js";
import { defineRevisionStoreConformance } from "../src/conformance/revisionStoreConformance.js";
import { MemoryRevisionStore } from "../src/catalog/memoryRevisionStore.js";
import type { PipelineRevision, RevisionSources } from "../src/catalog/revision.js";
import { CatalogChannelError, type ChannelTarget } from "../src/catalog/revisionStore.js";
import { catalogPath } from "../src/config/catalogSource.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

defineRevisionStoreConformance("memory", () => {
  const agentRevisions = new Set<string>();
  const key = (owner: string, projectKey: string, agentId: string, revision: number) =>
    `${owner}|${projectKey}|${agentId}|${revision}`;
  return {
    store: new MemoryRevisionStore(async (owner, projectKey, agentId, revision) =>
      agentRevisions.has(key(owner.id, projectKey, agentId, revision)),
    ),
    seedAgentRevision: async (owner, projectKey, agentId, revision) => {
      agentRevisions.add(key(owner.id, projectKey, agentId, revision));
    },
  };
});

defineRevisionStoreConformance("sqlite", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-revision-store-"));
  const db = new Database(path.join(dir, "state.db"));
  applyPendingMigrations(db);
  return {
    store: new SqliteRevisionStore(db),
    seedAgentRevision: async (owner, projectKey, agentId, revision) => {
      db.prepare(
        `INSERT INTO agent_revisions
           (owner_scope, project_key, agent_id, revision, definition_json, yaml_text, source, created_at)
         VALUES (?, ?, ?, ?, '{}', '', 'file', ?)`,
      ).run(owner.id, projectKey, agentId, revision, new Date().toISOString());
    },
    dispose: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
});

async function thrownBy(call: Promise<unknown>): Promise<unknown> {
  return call.then(() => undefined, (cause: unknown) => cause);
}

function expectStorageFailed(error: unknown, secrets: string[]): void {
  expect(error).toBeInstanceOf(CatalogChannelError);
  expect((error as CatalogChannelError).code).toBe("revision.storage_failed");
  expect((error as Error).cause).toBeUndefined();
  for (const secret of secrets) expect(inspect(error)).not.toContain(secret);
}

describe("revision store storage failures", () => {
  let logged: MockInstance<typeof console.error>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logged.mockRestore();
  });
  const target: ChannelTarget = { kind: "pipeline", projectKey: "proj", entry: catalogPath("p.pipeline.yaml") };
  const revision = { hash: "sha256:secret", key: { pipeline_id: "p", entry: "p.pipeline.yaml" } } as unknown as PipelineRevision;
  const sources = { "p.pipeline.yaml": "source text" } as unknown as RevisionSources;

  it("maps a SQLite failure in every method", async () => {
    const db = new Database(":memory:");
    applyPendingMigrations(db);
    db.exec("DROP TABLE catalog_revisions; DROP TABLE catalog_channels;");
    const store = new SqliteRevisionStore(db);
    for (const call of [
      () => store.putPipelineRevision(LOCAL_OWNER, revision, sources),
      () => store.getPipelineRevision(LOCAL_OWNER, revision.hash),
      () => store.setChannel(LOCAL_OWNER, target, "stable", revision.hash),
      () => store.getChannel(LOCAL_OWNER, target, "stable"),
      () => store.listChannels(LOCAL_OWNER, target),
    ]) {
      expectStorageFailed(await thrownBy(call()), ["sha256:secret", "source text", "catalog_"]);
    }
    expect(logged.mock.calls).toEqual(Array(5).fill(["revision store: storage failed (SQLITE_ERROR)"]));
    db.close();
  });

  it("maps a stored row that isn't JSON without quoting it", async () => {
    const db = new Database(":memory:");
    applyPendingMigrations(db);
    const store = new SqliteRevisionStore(db);
    await store.putPipelineRevision(LOCAL_OWNER, revision, sources);
    db.prepare("UPDATE catalog_revisions SET revision_json = 'source text'").run();
    expectStorageFailed(await thrownBy(store.getPipelineRevision(LOCAL_OWNER, revision.hash)), ["source text"]);
    expectStorageFailed(await thrownBy(store.setChannel(LOCAL_OWNER, target, "stable", revision.hash)), ["source text"]);
    expect(logged.mock.calls).toEqual(Array(2).fill(["revision store: storage failed (SyntaxError)"]));
    db.close();
  });

  it("maps a failing agent revision lookup in the memory store", async () => {
    const store = new MemoryRevisionStore(async () => {
      throw Object.assign(new Error("SELECT secret"), { code: "SELECT secret" });
    });
    const agent: ChannelTarget = { kind: "agent", projectKey: "proj", agentId: "helper" };
    expectStorageFailed(await thrownBy(store.setChannel(LOCAL_OWNER, agent, "stable", 1)), ["SELECT secret"]);
    expect(logged.mock.calls).toEqual([["revision store: storage failed (Error)"]]);
  });
});

describe("migration 034 catalog revisions", () => {
  it("adds the table and the run column on a store at version 33", () => {
    const db = new Database(":memory:");
    applySchemaThrough(db, 33);
    const before = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    expect(before.some((c) => c.name === "catalog_revision")).toBe(false);
    applyPendingMigrations(db);
    const after = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    expect(after.some((c) => c.name === "catalog_revision")).toBe(true);
    const table = db.prepare("PRAGMA table_info(catalog_revisions)").all() as Array<{ name: string }>;
    expect(table.map((c) => c.name)).toEqual([
      "owner_scope", "hash", "kind", "pipeline_id", "revision_json", "sources_json", "created_at",
    ]);
    db.close();
  });

  it("applies on a fresh store", () => {
    const fresh = new Database(":memory:");
    applyPendingMigrations(fresh);
    expect(fresh.prepare("SELECT count(*) AS n FROM catalog_channels").get()).toEqual({ n: 0 });
    fresh.close();
    const db = new Database(":memory:");
    applyPendingMigrations(db);
    expect(db.prepare("SELECT count(*) AS n FROM catalog_revisions").get()).toEqual({ n: 0 });
    db.close();
  });
});
