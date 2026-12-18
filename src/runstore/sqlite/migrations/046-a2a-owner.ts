import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";
import { A2A_SCHEMA_SQL } from "../schema.js";

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

/**
 * Every A2A row records the owner scope it belongs to. Existing rows are the local owner. Contexts,
 * tasks, message tombstones and artifacts are rebuilt with the owner in their keys. Artifact rows
 * gain `blob_key`, where new content lives in the blob store; `content_path` stays for rows written
 * before, whose content is still the file it names.
 *
 * A store from before the baseline held the A2A tables may lack them, and the run_stage columns
 * (`kind`, `result_stage_id`, `pinned_json`) used to be added when the A2A store opened, so a store
 * A2A never opened may lack those: both are added here first.
 */
export const MIGRATION_046 = {
  version: 46,
  name: "046_a2a_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(A2A_SCHEMA_SQL);
    if (!hasColumn(db, "a2a_tasks", "kind")) db.exec(`ALTER TABLE a2a_tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'invoke'`);
    if (!hasColumn(db, "a2a_tasks", "result_stage_id")) db.exec(`ALTER TABLE a2a_tasks ADD COLUMN result_stage_id TEXT`);
    if (!hasColumn(db, "a2a_tasks", "pinned_json")) db.exec(`ALTER TABLE a2a_tasks ADD COLUMN pinned_json TEXT`);
    db.exec(`
CREATE TABLE a2a_contexts_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  context_id TEXT NOT NULL,
  caller_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, context_id)
);
INSERT INTO a2a_contexts_owner (context_id, caller_id, created_at)
  SELECT context_id, caller_id, created_at FROM a2a_contexts;
DROP TABLE a2a_contexts;
ALTER TABLE a2a_contexts_owner RENAME TO a2a_contexts;

CREATE TABLE a2a_tasks_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  task_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  caller_id TEXT NOT NULL,
  publication_id TEXT NOT NULL,
  publication_revision TEXT NOT NULL,
  submission_key TEXT NOT NULL,
  run_id TEXT,
  state TEXT NOT NULL,
  result_json TEXT,
  kind TEXT NOT NULL DEFAULT 'invoke',
  result_stage_id TEXT,
  pinned_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, task_id),
  UNIQUE (owner_scope, submission_key)
);
INSERT INTO a2a_tasks_owner
  (task_id, context_id, caller_id, publication_id, publication_revision, submission_key, run_id, state, result_json,
   kind, result_stage_id, pinned_json, created_at, updated_at)
  SELECT task_id, context_id, caller_id, publication_id, publication_revision, submission_key, run_id, state, result_json,
         kind, result_stage_id, pinned_json, created_at, updated_at
    FROM a2a_tasks ORDER BY rowid;
DROP TABLE a2a_tasks;
ALTER TABLE a2a_tasks_owner RENAME TO a2a_tasks;
CREATE INDEX a2a_tasks_caller ON a2a_tasks (owner_scope, caller_id, created_at);
CREATE INDEX a2a_tasks_context ON a2a_tasks (owner_scope, context_id);
CREATE INDEX a2a_tasks_run ON a2a_tasks (owner_scope, run_id);

CREATE TABLE a2a_messages_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  caller_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  outcome_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, caller_id, message_id)
);
INSERT INTO a2a_messages_owner (caller_id, message_id, task_id, operation, request_hash, outcome_json, created_at)
  SELECT caller_id, message_id, task_id, operation, request_hash, outcome_json, created_at FROM a2a_messages;
DROP TABLE a2a_messages;
ALTER TABLE a2a_messages_owner RENAME TO a2a_messages;
CREATE INDEX a2a_messages_task ON a2a_messages (owner_scope, task_id);

CREATE TABLE a2a_artifacts_owner (
  owner_scope TEXT NOT NULL DEFAULT 'local',
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT,
  size INTEGER NOT NULL,
  blob_key TEXT,
  content_path TEXT,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (blob_key IS NOT NULL OR content_path IS NOT NULL)
);
INSERT INTO a2a_artifacts_owner (artifact_id, task_id, name, media_type, size, content_path, hash, created_at)
  SELECT artifact_id, task_id, name, media_type, size, content_path, hash, created_at FROM a2a_artifacts ORDER BY rowid;
DROP TABLE a2a_artifacts;
ALTER TABLE a2a_artifacts_owner RENAME TO a2a_artifacts;
CREATE INDEX a2a_artifacts_task ON a2a_artifacts (owner_scope, task_id);
`);
  },
};
