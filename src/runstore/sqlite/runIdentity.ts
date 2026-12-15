import type Database from "better-sqlite3";
import type { RunIdentity } from "../port.js";
import type { OwnerScope } from "../../owner/ownerScope.js";

/** `RunStore.readRunIdentity` over a bare connection, for callers that hold only the handle. */
export function readRunIdentityRow(db: Database.Database, owner: OwnerScope, runId: string): RunIdentity | undefined {
  const row = db
    .prepare(`SELECT pipeline_id, project_root, status, finished_at, origin FROM runs WHERE run_id = ? AND owner_scope = ?`)
    .get(runId, owner.id) as
    | { pipeline_id: string; project_root: string | null; status: string; finished_at: string | null; origin: string | null }
    | undefined;
  if (row === undefined) return undefined;
  return {
    pipelineId: row.pipeline_id,
    projectRoot: row.project_root,
    status: row.status,
    finishedAt: row.finished_at,
    origin: row.origin,
  };
}
