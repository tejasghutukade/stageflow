import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/**
 * One inbound delivery record for webhooks and agent messages.
 * Existing agent rows move here so a redelivery after upgrade still dedupes.
 */
export const MIGRATION_037 = {
  version: 37,
  name: "037_inbound_events",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE inbound_events (
  owner_scope TEXT NOT NULL,
  source TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  PRIMARY KEY (owner_scope, source, dedupe_key),
  CHECK (status IN ('in_progress', 'completed'))
);
CREATE UNIQUE INDEX idx_inbound_events_event ON inbound_events (owner_scope, event_id);
CREATE INDEX idx_inbound_events_received ON inbound_events (received_at);

INSERT INTO inbound_events (owner_scope, source, dedupe_key, event_id, received_at, status, result_json)
SELECT 'local', 'agent:' || project_key, dedupe_key, lower(hex(randomblob(16))), received_at, 'completed', NULL
FROM agent_inbound_events;

DROP TABLE agent_inbound_events;
`);
  },
};
