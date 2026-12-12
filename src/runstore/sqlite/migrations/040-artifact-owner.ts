import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

const TABLES = [
  "artifacts",
  "artifact_versions",
  "artifact_snapshots",
  "artifact_attempt_publishes",
  "artifact_origin_approvals",
  "artifact_search_dirty",
  "artifact_search_meta",
] as const;

/**
 * Every artifact row records the owner scope it belongs to. Existing rows are the local owner.
 * The full-text table `artifact_fts` has no owner column: a hit is always joined to `artifacts`,
 * which is filtered by owner. Primary keys stay as they are until the write paths take an owner.
 */
export const MIGRATION_040 = {
  version: 40,
  name: "040_artifact_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    for (const table of TABLES) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';`);
    }
    db.exec(`
CREATE INDEX idx_artifacts_owner ON artifacts (owner_scope, project_root_id);
CREATE INDEX idx_artifact_versions_owner ON artifact_versions (owner_scope, key);
CREATE INDEX idx_artifact_snapshots_owner ON artifact_snapshots (owner_scope, artifact_key);
CREATE INDEX idx_artifact_attempt_publishes_owner ON artifact_attempt_publishes (owner_scope, artifact_key);
CREATE INDEX idx_artifact_origin_approvals_owner ON artifact_origin_approvals (owner_scope, artifact_key);
`);
  },
};
