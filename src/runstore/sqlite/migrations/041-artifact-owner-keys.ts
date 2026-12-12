import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";
import { artifactFtsSql } from "../artifactFtsSchema.js";

/**
 * Artifact primary keys include the owner scope, so two owners can hold the same storage key.
 * The versions table is rebuilt before `artifacts` is dropped, so the old cascade never fires.
 * `artifact_fts` gains an `owner_scope` column and keeps every indexed row (they are all the local
 * owner's). A store without the full-text table (FTS5 unavailable) is left on the text scan.
 */
export const MIGRATION_041 = {
  version: 41,
  name: "041_artifact_owner_keys",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.pragma("defer_foreign_keys = ON");
    db.exec(`
CREATE TABLE artifacts_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  key TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_pipeline TEXT,
  owner_stage TEXT,
  owner_agent TEXT,
  project_root_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  current_version INTEGER NOT NULL,
  source_run_id TEXT,
  source_stage_id TEXT,
  source_attempt INTEGER,
  source_session_id TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  status TEXT NOT NULL DEFAULT 'available',
  expired_at TEXT,
  expired_reason TEXT,
  source TEXT,
  live_status TEXT,
  last_refreshed_at TEXT,
  last_error_code TEXT,
  scope TEXT NOT NULL DEFAULT 'project',
  PRIMARY KEY (owner_scope, key)
);
INSERT INTO artifacts_owner (
  owner_scope, key, owner_kind, owner_pipeline, owner_stage, owner_agent, project_root_id, id, title, description,
  tags_json, summary, kind, origin, current_version, source_run_id, source_stage_id, source_attempt, source_session_id,
  hidden, expires_at, created_at, updated_at, deleted_at, status, expired_at, expired_reason, source, live_status,
  last_refreshed_at, last_error_code, scope
)
SELECT
  owner_scope, key, owner_kind, owner_pipeline, owner_stage, owner_agent, project_root_id, id, title, description,
  tags_json, summary, kind, origin, current_version, source_run_id, source_stage_id, source_attempt, source_session_id,
  hidden, expires_at, created_at, updated_at, deleted_at, status, expired_at, expired_reason, source, live_status,
  last_refreshed_at, last_error_code, scope
FROM artifacts;

CREATE TABLE artifact_versions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_type TEXT,
  size_bytes INTEGER,
  content_hash TEXT,
  manifest_json TEXT,
  library TEXT,
  library_version TEXT,
  source_run_id TEXT,
  source_stage_id TEXT,
  source_attempt INTEGER,
  source_session_id TEXT,
  created_at TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  relative_path TEXT,
  storage TEXT,
  PRIMARY KEY (owner_scope, key, version),
  FOREIGN KEY (owner_scope, key) REFERENCES artifacts_owner(owner_scope, key) ON DELETE CASCADE
);
INSERT INTO artifact_versions_owner (
  owner_scope, key, version, content_type, size_bytes, content_hash, manifest_json, library, library_version,
  source_run_id, source_stage_id, source_attempt, source_session_id, created_at, pinned, relative_path, storage
)
SELECT
  v.owner_scope, v.key, v.version, v.content_type, v.size_bytes, v.content_hash, v.manifest_json, v.library, v.library_version,
  v.source_run_id, v.source_stage_id, v.source_attempt, v.source_session_id, v.created_at, v.pinned, v.relative_path, v.storage
FROM artifact_versions v
WHERE EXISTS (SELECT 1 FROM artifacts_owner a WHERE a.owner_scope = v.owner_scope AND a.key = v.key);

DROP TABLE artifact_versions;
DROP TABLE artifacts;
ALTER TABLE artifacts_owner RENAME TO artifacts;
ALTER TABLE artifact_versions_owner RENAME TO artifact_versions;

CREATE INDEX artifacts_project_updated ON artifacts (project_root_id, updated_at);
CREATE INDEX artifacts_owner_id ON artifacts (owner_kind, owner_pipeline, owner_stage, id);
CREATE INDEX artifacts_indexed_run_status ON artifacts (origin, status, source_run_id);
CREATE INDEX artifacts_scope_session ON artifacts (source_session_id) WHERE scope = 'session';
CREATE INDEX idx_artifacts_owner ON artifacts (owner_scope, project_root_id);
CREATE INDEX artifact_versions_key_pinned ON artifact_versions (key, pinned);
CREATE INDEX idx_artifact_versions_owner ON artifact_versions (owner_scope, key);

CREATE TABLE artifact_snapshots_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  artifact_key TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  value_json TEXT,
  fetched_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  PRIMARY KEY (owner_scope, artifact_key, binding_id, args_hash)
);
INSERT INTO artifact_snapshots_owner
  (owner_scope, artifact_key, binding_id, args_hash, value_json, fetched_at, duration_ms, status, error_code)
  SELECT owner_scope, artifact_key, binding_id, args_hash, value_json, fetched_at, duration_ms, status, error_code
  FROM artifact_snapshots;
DROP TABLE artifact_snapshots;
ALTER TABLE artifact_snapshots_owner RENAME TO artifact_snapshots;
CREATE INDEX idx_artifact_snapshots_owner ON artifact_snapshots (owner_scope, artifact_key);

CREATE TABLE artifact_attempt_publishes_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  run_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  artifact_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  unchanged INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, run_id, stage_id, attempt, artifact_key)
);
INSERT INTO artifact_attempt_publishes_owner
  (owner_scope, run_id, stage_id, attempt, artifact_key, version, unchanged, created_at)
  SELECT owner_scope, run_id, stage_id, attempt, artifact_key, version, unchanged, created_at
  FROM artifact_attempt_publishes;
DROP TABLE artifact_attempt_publishes;
ALTER TABLE artifact_attempt_publishes_owner RENAME TO artifact_attempt_publishes;
CREATE INDEX idx_artifact_attempt_publishes_owner ON artifact_attempt_publishes (owner_scope, artifact_key);

CREATE TABLE artifact_origin_approvals_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  artifact_key TEXT NOT NULL,
  origins_hash TEXT NOT NULL,
  origins_json TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  approved_by TEXT NOT NULL CHECK (approved_by IN ('console', 'cli', 'api')),
  PRIMARY KEY (owner_scope, artifact_key, origins_hash)
);
INSERT INTO artifact_origin_approvals_owner
  (owner_scope, artifact_key, origins_hash, origins_json, approved_at, approved_by)
  SELECT owner_scope, artifact_key, origins_hash, origins_json, approved_at, approved_by
  FROM artifact_origin_approvals;
DROP TABLE artifact_origin_approvals;
ALTER TABLE artifact_origin_approvals_owner RENAME TO artifact_origin_approvals;
CREATE INDEX idx_artifact_origin_approvals_owner ON artifact_origin_approvals (owner_scope, artifact_key);

CREATE TABLE artifact_search_dirty_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  key TEXT NOT NULL,
  PRIMARY KEY (owner_scope, key)
);
INSERT INTO artifact_search_dirty_owner (owner_scope, key) SELECT owner_scope, key FROM artifact_search_dirty;
DROP TABLE artifact_search_dirty;
ALTER TABLE artifact_search_dirty_owner RENAME TO artifact_search_dirty;
`);
    const fts = db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'artifact_fts'`).get();
    if (fts === undefined) return;
    db.exec(artifactFtsSql("artifact_fts_owner"));
    db.exec(`
INSERT INTO artifact_fts_owner (title, description, tags, summary, owner, body, project_root_id, key, owner_scope)
  SELECT title, description, tags, summary, owner, body, project_root_id, key, 'local' FROM artifact_fts;
DROP TABLE artifact_fts;
ALTER TABLE artifact_fts_owner RENAME TO artifact_fts;
`);
  },
};
