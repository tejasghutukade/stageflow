import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Which published version holds the copy of a run's file. */
export const MIGRATION_050 = {
  version: 50,
  name: "050_artifact_run_files",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE artifact_run_files (
  owner_scope TEXT NOT NULL,
  run_id TEXT NOT NULL,
  path TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  artifact_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, run_id, path)
);
CREATE INDEX idx_artifact_run_files_version ON artifact_run_files (owner_scope, artifact_key, version);
`);
  },
};
