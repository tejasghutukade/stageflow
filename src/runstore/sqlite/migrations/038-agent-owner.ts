import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

const TABLES = [
  "agent_definitions",
  "agent_revisions",
  "agent_sessions",
  "agent_messages",
  "agent_turns",
  "agent_spans",
  "agent_eval_scores",
  "agent_approvals",
  "agent_executed_payloads",
  "agent_outbound_sends",
  "agent_schedules",
  "agent_deliveries",
] as const;

/** Every agent row records the owner it belongs to. Existing rows are the local owner. */
export const MIGRATION_038 = {
  version: 38,
  name: "038_agent_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    for (const table of TABLES) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';`);
    }
    db.exec(`
CREATE TABLE agent_definitions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  current_revision INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  file_hash TEXT,
  issues_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, agent_id)
);
INSERT INTO agent_definitions_owner
  (owner_scope, project_key, agent_id, current_revision, archived, file_hash, issues_json, created_at, updated_at)
  SELECT owner_scope, project_key, agent_id, current_revision, archived, file_hash, issues_json, created_at, updated_at
  FROM agent_definitions;
DROP TABLE agent_definitions;
ALTER TABLE agent_definitions_owner RENAME TO agent_definitions;

CREATE TABLE agent_revisions_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  yaml_text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('console', 'file', 'author', 'restore', 'api')),
  author TEXT,
  summary TEXT,
  restored_from INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, agent_id, revision)
);
INSERT INTO agent_revisions_owner
  (owner_scope, project_key, agent_id, revision, definition_json, yaml_text, source, author, summary, restored_from, created_at)
  SELECT owner_scope, project_key, agent_id, revision, definition_json, yaml_text, source, author, summary, restored_from, created_at
  FROM agent_revisions;
DROP TABLE agent_revisions;
ALTER TABLE agent_revisions_owner RENAME TO agent_revisions;

CREATE TABLE agent_schedules_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  project_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  next_run_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, agent_id)
);
INSERT INTO agent_schedules_owner (owner_scope, project_key, agent_id, next_run_at)
  SELECT owner_scope, project_key, agent_id, next_run_at FROM agent_schedules;
DROP TABLE agent_schedules;
ALTER TABLE agent_schedules_owner RENAME TO agent_schedules;

DROP INDEX IF EXISTS agent_sessions_thread;
CREATE UNIQUE INDEX agent_sessions_thread ON agent_sessions (owner_scope, project_key, agent_id, thread_key)
  WHERE thread_key IS NOT NULL;

CREATE INDEX idx_agent_definitions_owner ON agent_definitions (owner_scope, project_key);
CREATE INDEX idx_agent_revisions_owner ON agent_revisions (owner_scope, project_key, agent_id);
CREATE INDEX idx_agent_sessions_owner ON agent_sessions (owner_scope, project_key, agent_id);
CREATE INDEX idx_agent_messages_owner ON agent_messages (owner_scope, session_id);
CREATE INDEX idx_agent_turns_owner ON agent_turns (owner_scope, session_id);
CREATE INDEX idx_agent_turns_owner_status ON agent_turns (owner_scope, status);
CREATE INDEX idx_agent_spans_owner ON agent_spans (owner_scope, turn_id);
CREATE INDEX idx_agent_eval_scores_owner ON agent_eval_scores (owner_scope, turn_id);
CREATE INDEX idx_agent_approvals_owner ON agent_approvals (owner_scope, session_id);
CREATE INDEX idx_agent_approvals_owner_pending ON agent_approvals (owner_scope, status, expires_at);
CREATE INDEX idx_agent_executed_owner ON agent_executed_payloads (owner_scope, session_id);
CREATE INDEX idx_agent_outbound_owner ON agent_outbound_sends (owner_scope, session_id);
CREATE INDEX idx_agent_schedules_owner ON agent_schedules (owner_scope, project_key, agent_id);
CREATE INDEX idx_agent_deliveries_owner ON agent_deliveries (owner_scope, session_id);
CREATE INDEX idx_agent_deliveries_owner_due ON agent_deliveries (owner_scope, state, next_attempt_at);
`);
  },
};
