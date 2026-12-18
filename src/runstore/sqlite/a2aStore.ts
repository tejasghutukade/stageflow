import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  TERMINAL_TASK_STATES,
  type A2aArtifactRow,
  type A2aCreateTask,
  type A2aFinishTask,
  type A2aRecordMessage,
  type A2aRemovedTask,
  type A2aStorePort,
  type A2aTaskRow,
  type MessageRecord,
} from "../../a2a/storePort.js";
import { ownerScope, type OwnerScope } from "../../owner/ownerScope.js";

const TERMINAL = `(${TERMINAL_TASK_STATES.map((state) => `'${state}'`).join(", ")})`;

const TASK_COLUMNS = `task_id, context_id, caller_id, publication_id, publication_revision, submission_key, run_id, state,
  result_json, kind, result_stage_id, pinned_json, created_at, updated_at`;

const ARTIFACT_COLUMNS = "artifact_id, task_id, name, media_type, size, blob_key, content_path, hash, created_at";

/** `A2aStorePort` over the `a2a_*` tables in `state.db`. */
export class SqliteA2aStore implements A2aStorePort {
  constructor(private readonly db: Database.Database) {}

  async ensureContext(owner: OwnerScope, callerId: string, contextId: string | undefined, now: string): Promise<string> {
    const id = contextId ?? randomUUID();
    if (contextId !== undefined) {
      const row = this.db
        .prepare("SELECT caller_id FROM a2a_contexts WHERE owner_scope = ? AND context_id = ?")
        .get(owner.id, contextId) as { caller_id: string } | undefined;
      if (row && row.caller_id !== callerId) throw new Error("Context belongs to a different caller");
      if (row) return contextId;
    }
    this.db
      .prepare("INSERT INTO a2a_contexts (owner_scope, context_id, caller_id, created_at) VALUES (?, ?, ?, ?)")
      .run(owner.id, id, callerId, now);
    return id;
  }

  async getMessage(owner: OwnerScope, callerId: string, messageId: string): Promise<MessageRecord | undefined> {
    const row = this.db
      .prepare(
        "SELECT task_id, request_hash, outcome_json FROM a2a_messages WHERE owner_scope = ? AND caller_id = ? AND message_id = ?",
      )
      .get(owner.id, callerId, messageId) as { task_id: string; request_hash: string; outcome_json: string | null } | undefined;
    if (!row) return undefined;
    return {
      taskId: row.task_id,
      requestHash: row.request_hash,
      outcome: row.outcome_json ? (JSON.parse(row.outcome_json) as unknown) : undefined,
    };
  }

  async recordMessage(owner: OwnerScope, message: A2aRecordMessage): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO a2a_messages (owner_scope, caller_id, message_id, task_id, operation, request_hash, outcome_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        message.callerId,
        message.messageId,
        message.taskId,
        message.operation,
        message.requestHash,
        JSON.stringify(message.outcome),
        message.now,
      );
  }

  async getTaskBySubmissionKey(owner: OwnerScope, submissionKey: string): Promise<A2aTaskRow | undefined> {
    return this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM a2a_tasks WHERE owner_scope = ? AND submission_key = ?`)
      .get(owner.id, submissionKey) as A2aTaskRow | undefined;
  }

  async createTask(owner: OwnerScope, task: A2aCreateTask): Promise<A2aTaskRow> {
    this.db
      .prepare(
        `INSERT INTO a2a_tasks
          (owner_scope, task_id, context_id, caller_id, publication_id, publication_revision, submission_key, run_id, state,
           result_json, kind, result_stage_id, pinned_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'submitted', NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        task.taskId,
        task.contextId,
        task.callerId,
        task.publicationId,
        task.publicationRevision,
        task.submissionKey,
        task.runId,
        task.kind ?? "invoke",
        task.resultStageId ?? null,
        task.pinned ? JSON.stringify(task.pinned) : null,
        task.now,
        task.now,
      );
    return (await this.getTask(owner, task.taskId))!;
  }

  async getTask(owner: OwnerScope, taskId: string): Promise<A2aTaskRow | undefined> {
    return this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM a2a_tasks WHERE owner_scope = ? AND task_id = ?`)
      .get(owner.id, taskId) as A2aTaskRow | undefined;
  }

  async listTasksForCaller(owner: OwnerScope, callerId: string, contextId: string | undefined): Promise<A2aTaskRow[]> {
    if (contextId !== undefined) {
      return this.db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM a2a_tasks WHERE owner_scope = ? AND caller_id = ? AND context_id = ? ORDER BY created_at ASC, rowid ASC`,
        )
        .all(owner.id, callerId, contextId) as A2aTaskRow[];
    }
    return this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM a2a_tasks WHERE owner_scope = ? AND caller_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(owner.id, callerId) as A2aTaskRow[];
  }

  async getArtifact(owner: OwnerScope, taskId: string, artifactId: string): Promise<A2aArtifactRow | undefined> {
    return this.db
      .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM a2a_artifacts WHERE owner_scope = ? AND task_id = ? AND artifact_id = ?`)
      .get(owner.id, taskId, artifactId) as A2aArtifactRow | undefined;
  }

  async listArtifacts(owner: OwnerScope, taskId: string): Promise<A2aArtifactRow[]> {
    return this.artifactRows(owner.id, taskId);
  }

  private artifactRows(ownerId: string, taskId: string): A2aArtifactRow[] {
    return this.db
      .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM a2a_artifacts WHERE owner_scope = ? AND task_id = ? ORDER BY rowid ASC`)
      .all(ownerId, taskId) as A2aArtifactRow[];
  }

  async finishTask(owner: OwnerScope, taskId: string, finish: A2aFinishTask): Promise<boolean> {
    return this.db.transaction(() => {
      const outcome = this.db
        .prepare(
          `UPDATE a2a_tasks SET state = ?, result_json = ?, updated_at = ?
            WHERE owner_scope = ? AND task_id = ? AND state NOT IN ${TERMINAL}`,
        )
        .run(finish.state, finish.resultJson, finish.now, owner.id, taskId);
      if (outcome.changes === 0) return false;
      const insert = this.db.prepare(
        `INSERT INTO a2a_artifacts (owner_scope, ${ARTIFACT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of finish.artifacts) {
        insert.run(
          owner.id,
          row.artifact_id,
          taskId,
          row.name,
          row.media_type,
          row.size,
          row.blob_key,
          row.content_path,
          row.hash,
          row.created_at,
        );
      }
      return true;
    })();
  }

  async hasTasksForCaller(owner: OwnerScope, callerId: string): Promise<boolean> {
    return (
      this.db.prepare("SELECT 1 FROM a2a_tasks WHERE owner_scope = ? AND caller_id = ? LIMIT 1").get(owner.id, callerId) !== undefined
    );
  }

  async countNonterminal(owner: OwnerScope, callerId: string): Promise<number> {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM a2a_tasks WHERE owner_scope = ? AND caller_id = ? AND state NOT IN ${TERMINAL}`)
      .get(owner.id, callerId) as { n: number };
    return row.n;
  }

  /** Deletes each task with its messages and artifact rows, one task per write. */
  private removeTasks(tasks: ReadonlyArray<{ owner_scope: string; task_id: string }>): A2aRemovedTask[] {
    const removed: A2aRemovedTask[] = [];
    for (const { owner_scope: ownerId, task_id: taskId } of tasks) {
      const artifacts = this.db.transaction(() => {
        const rows = this.artifactRows(ownerId, taskId);
        this.db.prepare("DELETE FROM a2a_artifacts WHERE owner_scope = ? AND task_id = ?").run(ownerId, taskId);
        this.db.prepare("DELETE FROM a2a_messages WHERE owner_scope = ? AND task_id = ?").run(ownerId, taskId);
        this.db.prepare("DELETE FROM a2a_tasks WHERE owner_scope = ? AND task_id = ?").run(ownerId, taskId);
        return rows;
      })();
      removed.push({ owner: ownerScope(ownerId), taskId, artifacts });
    }
    return removed;
  }

  async deleteTasksForRun(owner: OwnerScope, runId: string): Promise<A2aRemovedTask[]> {
    const tasks = this.db
      .prepare("SELECT owner_scope, task_id FROM a2a_tasks WHERE owner_scope = ? AND run_id = ?")
      .all(owner.id, runId) as Array<{ owner_scope: string; task_id: string }>;
    return this.removeTasks(tasks);
  }

  async pruneExpired(
    terminalCutoff: string,
    messageCutoff: string,
  ): Promise<{ removedTasks: A2aRemovedTask[]; removedMessages: number }> {
    const expired = this.db
      .prepare(`SELECT owner_scope, task_id FROM a2a_tasks WHERE state IN ${TERMINAL} AND updated_at < ?`)
      .all(terminalCutoff) as Array<{ owner_scope: string; task_id: string }>;
    const removedTasks = this.removeTasks(expired);
    const removedMessages = this.db.prepare("DELETE FROM a2a_messages WHERE created_at < ?").run(messageCutoff).changes;
    return { removedTasks, removedMessages };
  }
}
