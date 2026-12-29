import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Live pipeline and task catalog files, kept per owner when a Host stores definitions. */
export const MIGRATION_049 = {
  version: 49,
  name: "049_catalog_definitions",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE catalog_definition_files (
  owner_scope TEXT NOT NULL,
  project_key TEXT NOT NULL,
  path TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (owner_scope, project_key, path)
);
`);
  },
};
