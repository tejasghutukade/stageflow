import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Catalog revisions are stored per owner; each run records the revision it started on. */
export const MIGRATION_034 = {
  version: 34,
  name: "034_catalog_revisions",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE catalog_revisions (
  owner_scope TEXT NOT NULL,
  hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  pipeline_id TEXT NOT NULL,
  revision_json TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_scope, hash)
);
ALTER TABLE runs ADD COLUMN catalog_revision TEXT;
`);
  },
};
