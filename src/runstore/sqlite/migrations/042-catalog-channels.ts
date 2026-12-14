import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/**
 * `agent_sessions.current_revision_at_open`: the agent's current revision when a session opened, which
 * differs from `revision` when an entry point pinned an older one.
 *
 * `trigger_fires` keeps failed fires too: such a row has no run and carries an error code.
 *
 * Named channels that point at a catalog revision: a pipeline revision hash or an agent
 * revision number. `target_key` is the pipeline entry path, or `<project key>\0<agent id>`.
 */
export const MIGRATION_042 = {
  version: 42,
  name: "042_catalog_channels",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE catalog_channels (
  owner_scope TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('pipeline', 'agent')),
  target_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, target_kind, target_key, channel)
);

CREATE TABLE trigger_fires_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_id TEXT NOT NULL,
  run_id TEXT,
  fired_at TEXT NOT NULL,
  error_code TEXT,
  error TEXT
);
INSERT INTO trigger_fires_next (id, trigger_id, run_id, fired_at)
  SELECT id, trigger_id, run_id, fired_at FROM trigger_fires;
DROP TABLE trigger_fires;
ALTER TABLE trigger_fires_next RENAME TO trigger_fires;
CREATE INDEX trigger_fires_trigger_fired ON trigger_fires (trigger_id, fired_at DESC);

ALTER TABLE agent_sessions ADD COLUMN current_revision_at_open INTEGER;
`);
  },
};
