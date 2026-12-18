import { randomUUID } from "node:crypto";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import {
  isTerminalTaskState,
  type A2aArtifactRow,
  type A2aCreateTask,
  type A2aFinishTask,
  type A2aRecordMessage,
  type A2aRemovedTask,
  type A2aStorePort,
  type A2aTaskRow,
  type MessageRecord,
} from "./storePort.js";

const key = (...parts: string[]): string => JSON.stringify(parts);
const clone = <T>(value: T): T => structuredClone(value);

type Owned<T> = T & { owner: string };
type StoredMessage = Owned<{ callerId: string; messageId: string; taskId: string; requestHash: string; outcomeJson: string; createdAt: string }>;

/** `A2aStorePort` in process memory, for tests and embedders. */
export class MemoryA2aStore implements A2aStorePort {
  private readonly contexts = new Map<string, string>();
  private readonly tasks: Array<Owned<A2aTaskRow>> = [];
  private readonly messages = new Map<string, StoredMessage>();
  private readonly artifacts: Array<Owned<A2aArtifactRow>> = [];

  private task(owner: OwnerScope, taskId: string): Owned<A2aTaskRow> | undefined {
    return this.tasks.find((row) => row.owner === owner.id && row.task_id === taskId);
  }

  private static row({ owner: _owner, ...row }: Owned<A2aTaskRow>): A2aTaskRow {
    return clone(row);
  }

  private static artifact({ owner: _owner, ...row }: Owned<A2aArtifactRow>): A2aArtifactRow {
    return clone(row);
  }

  async ensureContext(owner: OwnerScope, callerId: string, contextId: string | undefined, _now: string): Promise<string> {
    const id = contextId ?? randomUUID();
    const existing = this.contexts.get(key(owner.id, id));
    if (existing !== undefined && existing !== callerId) throw new Error("Context belongs to a different caller");
    this.contexts.set(key(owner.id, id), callerId);
    return id;
  }

  async getMessage(owner: OwnerScope, callerId: string, messageId: string): Promise<MessageRecord | undefined> {
    const row = this.messages.get(key(owner.id, callerId, messageId));
    if (!row) return undefined;
    return { taskId: row.taskId, requestHash: row.requestHash, outcome: JSON.parse(row.outcomeJson) as unknown };
  }

  async recordMessage(owner: OwnerScope, message: A2aRecordMessage): Promise<void> {
    const id = key(owner.id, message.callerId, message.messageId);
    if (this.messages.has(id)) throw new Error("A2A message already recorded");
    this.messages.set(id, {
      owner: owner.id,
      callerId: message.callerId,
      messageId: message.messageId,
      taskId: message.taskId,
      requestHash: message.requestHash,
      outcomeJson: JSON.stringify(message.outcome),
      createdAt: message.now,
    });
  }

  async getTaskBySubmissionKey(owner: OwnerScope, submissionKey: string): Promise<A2aTaskRow | undefined> {
    const row = this.tasks.find((task) => task.owner === owner.id && task.submission_key === submissionKey);
    return row && MemoryA2aStore.row(row);
  }

  async createTask(owner: OwnerScope, task: A2aCreateTask): Promise<A2aTaskRow> {
    if (this.task(owner, task.taskId)) throw new Error("A2A task already exists");
    if (this.tasks.some((row) => row.owner === owner.id && row.submission_key === task.submissionKey)) {
      throw new Error("A2A submission key already used");
    }
    const row: Owned<A2aTaskRow> = {
      owner: owner.id,
      task_id: task.taskId,
      context_id: task.contextId,
      caller_id: task.callerId,
      publication_id: task.publicationId,
      publication_revision: task.publicationRevision,
      submission_key: task.submissionKey,
      run_id: task.runId,
      state: "submitted",
      result_json: null,
      kind: task.kind ?? "invoke",
      result_stage_id: task.resultStageId ?? null,
      pinned_json: task.pinned ? JSON.stringify(task.pinned) : null,
      created_at: task.now,
      updated_at: task.now,
    };
    this.tasks.push(row);
    return MemoryA2aStore.row(row);
  }

  async getTask(owner: OwnerScope, taskId: string): Promise<A2aTaskRow | undefined> {
    const row = this.task(owner, taskId);
    return row && MemoryA2aStore.row(row);
  }

  async listTasksForCaller(owner: OwnerScope, callerId: string, contextId: string | undefined): Promise<A2aTaskRow[]> {
    return this.tasks
      .filter((row) => row.owner === owner.id && row.caller_id === callerId && (contextId === undefined || row.context_id === contextId))
      .map((row, index) => ({ row, index }))
      .sort((a, b) => (a.row.created_at < b.row.created_at ? -1 : a.row.created_at > b.row.created_at ? 1 : a.index - b.index))
      .map(({ row }) => MemoryA2aStore.row(row));
  }

  async getArtifact(owner: OwnerScope, taskId: string, artifactId: string): Promise<A2aArtifactRow | undefined> {
    const row = this.artifacts.find((a) => a.owner === owner.id && a.task_id === taskId && a.artifact_id === artifactId);
    return row && MemoryA2aStore.artifact(row);
  }

  async listArtifacts(owner: OwnerScope, taskId: string): Promise<A2aArtifactRow[]> {
    return this.artifacts.filter((a) => a.owner === owner.id && a.task_id === taskId).map((a) => MemoryA2aStore.artifact(a));
  }

  async finishTask(owner: OwnerScope, taskId: string, finish: A2aFinishTask): Promise<boolean> {
    const row = this.task(owner, taskId);
    if (!row || isTerminalTaskState(row.state)) return false;
    if (finish.artifacts.some((a) => this.artifacts.some((existing) => existing.artifact_id === a.artifact_id))) {
      throw new Error("A2A artifact already exists");
    }
    row.state = finish.state;
    row.result_json = finish.resultJson;
    row.updated_at = finish.now;
    for (const artifact of finish.artifacts) this.artifacts.push({ ...clone(artifact), task_id: taskId, owner: owner.id });
    return true;
  }

  async hasTasksForCaller(owner: OwnerScope, callerId: string): Promise<boolean> {
    return this.tasks.some((row) => row.owner === owner.id && row.caller_id === callerId);
  }

  async countNonterminal(owner: OwnerScope, callerId: string): Promise<number> {
    return this.tasks.filter((row) => row.owner === owner.id && row.caller_id === callerId && !isTerminalTaskState(row.state)).length;
  }

  private removeTasks(rows: Array<Owned<A2aTaskRow>>): A2aRemovedTask[] {
    const removed: A2aRemovedTask[] = [];
    for (const row of rows) {
      const owned = (entry: { owner: string }) => entry.owner === row.owner;
      const artifacts = this.artifacts.filter((a) => owned(a) && a.task_id === row.task_id);
      removed.push({ owner: ownerScope(row.owner), taskId: row.task_id, artifacts: artifacts.map((a) => MemoryA2aStore.artifact(a)) });
      for (const artifact of artifacts) this.artifacts.splice(this.artifacts.indexOf(artifact), 1);
      for (const [id, message] of this.messages) if (owned(message) && message.taskId === row.task_id) this.messages.delete(id);
      this.tasks.splice(this.tasks.indexOf(row), 1);
    }
    return removed;
  }

  async deleteTasksForRun(owner: OwnerScope, runId: string): Promise<A2aRemovedTask[]> {
    return this.removeTasks(this.tasks.filter((row) => row.owner === owner.id && row.run_id === runId));
  }

  async pruneExpired(terminalCutoff: string, messageCutoff: string): Promise<{ removedTasks: A2aRemovedTask[]; removedMessages: number }> {
    const removedTasks = this.removeTasks(
      this.tasks.filter((row) => isTerminalTaskState(row.state) && row.updated_at < terminalCutoff),
    );
    let removedMessages = 0;
    for (const [id, message] of this.messages) {
      if (message.createdAt < messageCutoff) {
        this.messages.delete(id);
        removedMessages += 1;
      }
    }
    return { removedTasks, removedMessages };
  }
}
