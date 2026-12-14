import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/**
 * Every function row records the owner scope it belongs to. Existing rows are the local owner.
 * Definitions, revisions and pins are keyed per owner, so those tables are rebuilt with the owner
 * in their primary key. Invocation history gains the column, and its list index the owner.
 */
export const MIGRATION_044 = {
  version: 44,
  name: "044_function_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE function_definitions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_key TEXT NOT NULL,
  function_id TEXT NOT NULL,
  current_revision INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  file_hash TEXT,
  issues_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, function_id)
);
INSERT INTO function_definitions_owner
  (project_key, function_id, current_revision, deleted, file_hash, issues_json, created_at, updated_at)
  SELECT project_key, function_id, current_revision, deleted, file_hash, issues_json, created_at, updated_at
    FROM function_definitions;
DROP TABLE function_definitions;
ALTER TABLE function_definitions_owner RENAME TO function_definitions;

CREATE TABLE function_revisions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_key TEXT NOT NULL,
  function_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  yaml_text TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  contract_version INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('console', 'file', 'api')),
  author TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, function_id, revision)
);
INSERT INTO function_revisions_owner
  (project_key, function_id, revision, definition_json, yaml_text, source_hash, contract_version, source, author, summary, created_at)
  SELECT project_key, function_id, revision, definition_json, yaml_text, source_hash, contract_version, source, author, summary, created_at
    FROM function_revisions;
DROP TABLE function_revisions;
ALTER TABLE function_revisions_owner RENAME TO function_revisions;

CREATE TABLE function_pins_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_key TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('run', 'session')),
  scope_id TEXT NOT NULL,
  function_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  contract_version INTEGER NOT NULL,
  pinned_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, scope, scope_id, function_id)
);
INSERT INTO function_pins_owner
  (project_key, scope, scope_id, function_id, revision, source_hash, contract_version, pinned_at)
  SELECT project_key, scope, scope_id, function_id, revision, source_hash, contract_version, pinned_at
    FROM function_pins;
DROP TABLE function_pins;
ALTER TABLE function_pins_owner RENAME TO function_pins;

ALTER TABLE function_invocations ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';
DROP INDEX function_invocations_function;
CREATE INDEX function_invocations_function
  ON function_invocations (owner_scope, project_key, function_id, created_at);
`);
  },
};
