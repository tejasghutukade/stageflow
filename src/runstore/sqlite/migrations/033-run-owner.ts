import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Every run records the owner that started it. Existing rows are the local owner. */
export const MIGRATION_033 = {
  version: 33,
  name: "033_run_owner",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
ALTER TABLE runs ADD COLUMN owner_scope TEXT NOT NULL DEFAULT 'local';
`);
  },
};
