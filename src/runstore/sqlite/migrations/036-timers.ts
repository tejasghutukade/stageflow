import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Durable timers: "at time T, do X for owner O", claimed by whoever runs timers. */
export const MIGRATION_036 = {
  version: 36,
  name: "036_timers",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE timers (
  owner_scope TEXT NOT NULL,
  timer_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  due_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  claim_token TEXT,
  claim_expires_at TEXT,
  PRIMARY KEY (owner_scope, timer_id)
);
CREATE INDEX idx_timers_due ON timers (due_at);
`);
  },
};
