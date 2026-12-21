import type Database from "better-sqlite3";
import { PACKAGE_VERSION } from "../../../package-meta.js";

/**
 * Host-wide web chat link claims: one slug, one agent, across every owner and project. The first claim wins.
 * Every link an agent's current revision carries is claimed here, by the agent that carried it first (its oldest
 * revision with that link); a link two agents carry goes to the earlier one.
 */
export const MIGRATION_047 = {
  version: 47,
  name: "047_web_chat_slug_claims",
  minStageflowVersion: PACKAGE_VERSION,
  up(db: Database.Database): void {
    db.exec(`
CREATE TABLE agent_web_chat_slugs (
  slug TEXT PRIMARY KEY,
  owner_scope TEXT NOT NULL,
  project_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);
CREATE INDEX idx_agent_web_chat_slugs_agent ON agent_web_chat_slugs (owner_scope, project_key, agent_id);
INSERT OR IGNORE INTO agent_web_chat_slugs (slug, owner_scope, project_key, agent_id, claimed_at)
SELECT c.slug, c.owner_scope, c.project_key, c.agent_id, c.first_at FROM (
  SELECT
    json_extract(r.definition_json, '$.web_chat.slug') AS slug,
    d.owner_scope AS owner_scope,
    d.project_key AS project_key,
    d.agent_id AS agent_id,
    (SELECT MIN(r2.created_at) FROM agent_revisions r2
      WHERE r2.owner_scope = d.owner_scope AND r2.project_key = d.project_key AND r2.agent_id = d.agent_id
        AND json_extract(r2.definition_json, '$.web_chat.slug') = json_extract(r.definition_json, '$.web_chat.slug')) AS first_at
  FROM agent_definitions d
  JOIN agent_revisions r
    ON r.owner_scope = d.owner_scope AND r.project_key = d.project_key AND r.agent_id = d.agent_id AND r.revision = d.current_revision
  WHERE d.current_revision > 0 AND json_extract(r.definition_json, '$.web_chat.slug') IS NOT NULL
) c
ORDER BY c.first_at, c.owner_scope, c.project_key, c.agent_id;
`);
  },
};
