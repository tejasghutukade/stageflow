import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/** Why an agent turn failed, beside its error code: the failure's message (for example the provider's refusal). */
export const MIGRATION_048 = {
  version: 48,
  name: "048_agent_turn_error_message",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`ALTER TABLE agent_turns ADD COLUMN error_message TEXT`);
  },
};
