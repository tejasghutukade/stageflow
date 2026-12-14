import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

const TABLES = [
  "eval_runs",
  "eval_cases",
  "eval_results",
  "eval_grades",
  "eval_result_reviews",
  "eval_result_tags",
  "eval_grader_labels",
  "eval_result_suggestions",
  "eval_calibrations",
] as const;

/**
 * Every eval row records the owner scope it belongs to. Existing rows are the local owner.
 * Run numbers, grader versions and failure types are per owner, so the tables keyed by
 * project and eval are rebuilt with the owner in their key, and so is the run number index. The
 * per-eval list index gains the owner too and replaces `eval_runs_eval`.
 */
export const MIGRATION_043 = {
  version: 43,
  name: "043_eval_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    for (const table of TABLES) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';`);
    }
    db.exec(`
CREATE TABLE eval_run_counters_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_root TEXT NOT NULL,
  eval_id TEXT NOT NULL,
  last_number INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, project_root, eval_id)
);
INSERT INTO eval_run_counters_owner (project_root, eval_id, last_number)
  SELECT project_root, eval_id, last_number FROM eval_run_counters;
DROP TABLE eval_run_counters;
ALTER TABLE eval_run_counters_owner RENAME TO eval_run_counters;

CREATE TABLE eval_grader_versions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_root TEXT NOT NULL,
  eval_id TEXT NOT NULL,
  grader_id TEXT NOT NULL,
  grader_hash TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_root, eval_id, grader_id, grader_hash)
);
INSERT INTO eval_grader_versions_owner (project_root, eval_id, grader_id, grader_hash, ordinal, first_seen_at)
  SELECT project_root, eval_id, grader_id, grader_hash, ordinal, first_seen_at FROM eval_grader_versions;
DROP TABLE eval_grader_versions;
ALTER TABLE eval_grader_versions_owner RENAME TO eval_grader_versions;

CREATE TABLE eval_failure_types_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_root TEXT NOT NULL,
  eval_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_root, eval_id, name COLLATE NOCASE)
);
INSERT INTO eval_failure_types_owner (project_root, eval_id, name, created_at)
  SELECT project_root, eval_id, name, created_at FROM eval_failure_types ORDER BY rowid;
DROP TABLE eval_failure_types;
ALTER TABLE eval_failure_types_owner RENAME TO eval_failure_types;

DROP INDEX eval_runs_number;
CREATE UNIQUE INDEX eval_runs_number ON eval_runs (owner_scope, project_root, eval_id, run_number);
DROP INDEX eval_runs_eval;
CREATE INDEX idx_eval_runs_owner ON eval_runs (owner_scope, project_root, eval_id, created_at DESC);
CREATE INDEX idx_eval_calibrations_owner ON eval_calibrations (owner_scope, project_root, eval_id, grader_id, created_at);
`);
  },
};
