import type Database from "better-sqlite3";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StoreSchemaError } from "../storeSchemaError.js";
import { MIGRATION_001 } from "./001-baseline.js";
import { MIGRATION_002 } from "./002-repository-binding.js";
import { MIGRATION_003 } from "./003-run-lifecycle.js";
import { MIGRATION_004 } from "./004-auto-resume-count.js";
import { MIGRATION_005 } from "./005-config-origins.js";
import { MIGRATION_006 } from "./006-pipeline-body-and-caller.js";
import { MIGRATION_007 } from "./007-projects-registry.js";
import { MIGRATION_008 } from "./008-triggers-table.js";
import { MIGRATION_009 } from "./009-trigger-next-run.js";
import { MIGRATION_010 } from "./010-trigger-adapter-state.js";
import { MIGRATION_011 } from "./011-email-dispatch-key.js";
import { MIGRATION_012 } from "./012-trigger-fires.js";
import { MIGRATION_013 } from "./013-agents.js";
import { MIGRATION_014 } from "./014-agent-deliveries.js";
import { MIGRATION_015 } from "./015-evals.js";
import { MIGRATION_016 } from "./016-eval-subject-ref.js";
import { MIGRATION_017 } from "./017-eval-result-suggestions.js";
import { MIGRATION_018 } from "./018-eval-grader-labels.js";
import { MIGRATION_019 } from "./019-agent-session-rollover.js";
import { MIGRATION_020 } from "./020-functions.js";
import { MIGRATION_021 } from "./021-function-invocations.js";
import { MIGRATION_022 } from "./022-function-route.js";
import { MIGRATION_023 } from "./023-artifacts.js";
import { MIGRATION_024 } from "./024-artifact-retention.js";
import { MIGRATION_025 } from "./025-reserved-search.js";
import { MIGRATION_026 } from "./026-artifact-publish.js";
import { MIGRATION_027 } from "./027-artifact-search.js";
import { MIGRATION_028 } from "./028-artifact-attempt-publishes.js";
import { MIGRATION_029 } from "./029-artifact-snapshots.js";
import { MIGRATION_030 } from "./030-artifact-origin-approvals.js";
import { MIGRATION_031 } from "./031-agent-message-parts.js";
import { MIGRATION_032 } from "./032-artifact-scope.js";
import { MIGRATION_033 } from "./033-run-owner.js";
import { MIGRATION_034 } from "./034-catalog-revisions.js";
import { MIGRATION_035 } from "./035-run-events.js";
import { MIGRATION_036 } from "./036-timers.js";
import { MIGRATION_037 } from "./037-inbound-events.js";
import { MIGRATION_038 } from "./038-agent-owner.js";
import { MIGRATION_039 } from "./039-run-engine.js";
import { MIGRATION_040 } from "./040-artifact-owner.js";
import { MIGRATION_041 } from "./041-artifact-owner-keys.js";
import { MIGRATION_042 } from "./042-catalog-channels.js";
import { MIGRATION_043 } from "./043-eval-owner.js";
import { MIGRATION_044 } from "./044-function-owner.js";
import { MIGRATION_045 } from "./045-trigger-project-owner.js";
import { MIGRATION_046 } from "./046-a2a-owner.js";
import { MIGRATION_047 } from "./047-web-chat-slug-claims.js";
import { MIGRATION_048 } from "./048-agent-turn-error-message.js";
import { MIGRATION_049 } from "./049-catalog-definitions.js";
import { MIGRATION_050 } from "./050-artifact-run-files.js";

export type SqliteMigration = {
  version: number;
  name: string;
  minStageflowVersion: string;
  up: (db: Database.Database) => void;
};

const DEFAULT_MIGRATIONS: SqliteMigration[] = [
  MIGRATION_001,
  MIGRATION_002,
  MIGRATION_003,
  MIGRATION_004,
  MIGRATION_005,
  MIGRATION_006,
  MIGRATION_007,
  MIGRATION_008,
  MIGRATION_009,
  MIGRATION_010,
  MIGRATION_011,
  MIGRATION_012,
  MIGRATION_013,
  MIGRATION_014,
  MIGRATION_015,
  MIGRATION_016,
  MIGRATION_017,
  MIGRATION_018,
  MIGRATION_019,
  MIGRATION_020,
  MIGRATION_021,
  MIGRATION_022,
  MIGRATION_023,
  MIGRATION_024,
  MIGRATION_025,
  MIGRATION_026,
  MIGRATION_027,
  MIGRATION_028,
  MIGRATION_029,
  MIGRATION_030,
  MIGRATION_031,
  MIGRATION_032,
  MIGRATION_033,
  MIGRATION_034,
  MIGRATION_035,
  MIGRATION_036,
  MIGRATION_037,
  MIGRATION_038,
  MIGRATION_039,
  MIGRATION_040,
  MIGRATION_041,
  MIGRATION_042,
  MIGRATION_043,
  MIGRATION_044,
  MIGRATION_045,
  MIGRATION_046,
  MIGRATION_047,
  MIGRATION_048,
  MIGRATION_049,
  MIGRATION_050
];

export const STORE_MIGRATIONS: readonly SqliteMigration[] = DEFAULT_MIGRATIONS;

export const CURRENT_SCHEMA_VERSION =
  DEFAULT_MIGRATIONS[DEFAULT_MIGRATIONS.length - 1]!.version;

export type SchemaMigrationRow = {
  version: number;
  name: string;
  applied_at: string;
  min_stageflow_version: string;
};

function throwStoreSchemaTooNew(
  db: Database.Database,
  version: number,
  maxKnown: number,
): never {
  const row = readSchemaMigrationRow(db, version);
  const minVersion = row?.min_stageflow_version ?? "unknown";
  throw new StoreSchemaError(
    `store_schema_too_new: on_disk=${version} binary_max=${maxKnown} min_stageflow=${minVersion}`,
    "store_schema_too_new",
  );
}

export function readSchemaMigrationRow(
  db: Database.Database,
  version: number,
): SchemaMigrationRow | undefined {
  const table = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    )
    .get() as { name: string } | undefined;
  if (!table) return undefined;
  return db
    .prepare(
      `SELECT version, name, applied_at, min_stageflow_version FROM schema_migrations WHERE version = ?`,
    )
    .get(version) as SchemaMigrationRow | undefined;
}

export function assertSchemaVersion(
  db: Database.Database,
  options?: { migrations?: SqliteMigration[] },
): void {
  const migrations = options?.migrations ?? DEFAULT_MIGRATIONS;
  const version = db.pragma("user_version", { simple: true }) as number;
  const maxKnown = migrations[migrations.length - 1]?.version ?? 0;
  if (version > maxKnown) {
    throwStoreSchemaTooNew(db, version, maxKnown);
  }
  if (version < maxKnown) {
    throw new StoreSchemaError(
      `store_schema_migration_required: on_disk=${version} binary_max=${maxKnown}`,
      "store_schema_migration_required",
    );
  }
}

function noteUpdateMigrationProgress(migration: number, done = false): void {
  const file = process.env.STAGEFLOW_UPDATE_PROGRESS_FILE;
  if (file === undefined || file.trim() === "") return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ at: new Date().toISOString(), migration, done })}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // progress only extends the updater's health deadline
  }
}

export function applyPendingMigrations(
  db: Database.Database,
  options?: { migrations?: SqliteMigration[] },
): void {
  const migrations = options?.migrations ?? DEFAULT_MIGRATIONS;
  let version = db.pragma("user_version", { simple: true }) as number;
  const maxKnown = migrations[migrations.length - 1]?.version ?? 0;
  if (version > maxKnown) {
    throwStoreSchemaTooNew(db, version, maxKnown);
  }
  const startVersion = version;
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    if (migration.version !== version + 1) {
      throw new Error(
        `Missing migration between schema version ${version} and ${migration.version}`,
      );
    }
    noteUpdateMigrationProgress(migration.version);
    db.transaction(() => {
      migration.up(db);
      const appliedAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO schema_migrations (version, name, applied_at, min_stageflow_version)
         VALUES (@version, @name, @applied_at, @min_stageflow_version)`,
      ).run({
        version: migration.version,
        name: migration.name,
        applied_at: appliedAt,
        min_stageflow_version: migration.minStageflowVersion,
      });
      db.pragma(`user_version = ${migration.version}`);
    })();
    version = migration.version;
  }
  if (version !== startVersion) noteUpdateMigrationProgress(version, true);
}
