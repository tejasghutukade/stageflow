import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Which engine drives the run. Existing rows stay on the current engine. */
export const MIGRATION_039 = {
  version: 39,
  name: "039_run_engine",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`ALTER TABLE runs ADD COLUMN engine TEXT NOT NULL DEFAULT 'current';`);
  },
};
