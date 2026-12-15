import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/**
 * Triggers, their fires and adapter state, and registered projects record the owner they belong to.
 * Existing rows are the local owner. Projects and adapter state are keyed per owner, so those tables are
 * rebuilt with the owner in their primary key; the fire list index gains the owner.
 */
export const MIGRATION_045 = {
  version: 45,
  name: "045_trigger_project_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
ALTER TABLE triggers ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';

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
`);
  },
};
