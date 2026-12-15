import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/**
 * Triggers, their fires and adapter state, registered projects, run submissions and run dispatch keys
 * are keyed per owner. Existing trigger, fire, adapter-state and project rows are the local owner; an
 * existing submission takes the owner of its run. Triggers, adapter state, projects and submissions are
 * rebuilt with the owner in their primary key; the dispatch-key and fire-list indexes gain the owner.
 * A store first created before run submissions existed gets the table here.
 */
export const MIGRATION_045 = {
  version: 45,
  name: "045_trigger_project_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE triggers_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  id TEXT NOT NULL,
  definition_ref TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_fired_at TEXT,
  last_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  next_run_at TEXT,
  PRIMARY KEY (owner_scope, id)
);
INSERT INTO triggers_owner (id, definition_ref, enabled, last_fired_at, last_run_id, created_at, updated_at, next_run_at)
  SELECT id, definition_ref, enabled, last_fired_at, last_run_id, created_at, updated_at, next_run_at FROM triggers;
DROP TABLE triggers;
ALTER TABLE triggers_owner RENAME TO triggers;

ALTER TABLE trigger_fires ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';
DROP INDEX IF EXISTS trigger_fires_trigger_fired;
CREATE INDEX trigger_fires_owner_trigger_fired ON trigger_fires (owner_scope, trigger_id, fired_at DESC);

CREATE TABLE trigger_adapter_state_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  trigger_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, trigger_id, key)
);
INSERT INTO trigger_adapter_state_owner (trigger_id, key, value, updated_at)
  SELECT trigger_id, key, value, updated_at FROM trigger_adapter_state;
DROP TABLE trigger_adapter_state;
ALTER TABLE trigger_adapter_state_owner RENAME TO trigger_adapter_state;

CREATE TABLE projects_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_root TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_root)
);
INSERT INTO projects_owner (project_root, created_at)
  SELECT project_root, created_at FROM projects;
DROP TABLE projects;
ALTER TABLE projects_owner RENAME TO projects;

CREATE TABLE IF NOT EXISTS run_submissions (
  submission_key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id)
);
CREATE TABLE run_submissions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  submission_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id),
  PRIMARY KEY (owner_scope, submission_key)
);
INSERT INTO run_submissions_owner (owner_scope, submission_key, request_hash, run_id)
  SELECT COALESCE(r.owner_scope, 'local'), s.submission_key, s.request_hash, s.run_id
    FROM run_submissions s LEFT JOIN runs r ON r.run_id = s.run_id;
DROP TABLE run_submissions;
ALTER TABLE run_submissions_owner RENAME TO run_submissions;

DROP INDEX IF EXISTS idx_runs_dispatch_key;
CREATE UNIQUE INDEX idx_runs_owner_dispatch_key ON runs (owner_scope, dispatch_key);
`);
  },
};
