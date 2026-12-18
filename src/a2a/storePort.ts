import type { OwnerScope } from "../owner/ownerScope.js";

export type TaskState = "submitted" | "working" | "input-required" | "completed" | "failed" | "canceled";

export type TerminalTaskState = "completed" | "failed" | "canceled";

export const TERMINAL_TASK_STATES: readonly TerminalTaskState[] = ["completed", "failed", "canceled"];

export function isTerminalTaskState(state: TaskState): state is TerminalTaskState {
  return (TERMINAL_TASK_STATES as readonly TaskState[]).includes(state);
}

export type TaskKind = "invoke" | "standalone";

export type A2aTaskRow = {
  task_id: string;
  context_id: string;
  caller_id: string;
  publication_id: string;
  publication_revision: string;
  submission_key: string;
  run_id: string | null;
  state: TaskState;
  result_json: string | null;
  /** "invoke" (published-capability task) or "standalone" (ADR-0001 run_stage wildcard task). */
  kind: TaskKind;
  /**
   * For a "standalone" task started from a single `stage`, the stage whose
   * envelope is the task result. Null for a "standalone" task started from a
   * `pipeline` (no single designated result stage) and always null for "invoke".
   */
  result_stage_id: string | null;
  /** JSON of {@link PinnedPublication}, set at creation so a later registry change cannot alter an in-flight "invoke" task. Null for rows from before this column existed. */
  pinned_json: string | null;
  created_at: string;
  updated_at: string;
};

/** What finalising, projecting and answering need from the publication a task started under. */
export type PinnedPublication = {
  resultStage: string;
  includePayload: boolean;
  artifacts: string[];
  callerAnswerableStages: string[];
};

/**
 * A frozen artifact's metadata. Its bytes live in the Host's `BlobStore` under `blob_key`; a row
 * written before blob keys existed has none and names the file it was written to in `content_path`.
 */
export type A2aArtifactRow = {
  artifact_id: string;
  task_id: string;
  name: string;
  media_type: string | null;
  size: number;
  blob_key: string | null;
  content_path: string | null;
  hash: string;
  created_at: string;
};

export type MessageRecord = {
  taskId: string;
  requestHash: string;
  outcome: unknown;
};

export type A2aCreateTask = {
  taskId: string;
  contextId: string;
  callerId: string;
  publicationId: string;
  publicationRevision: string;
  submissionKey: string;
  runId: string;
  kind?: TaskKind;
  resultStageId?: string | null;
  pinned?: PinnedPublication;
  now: string;
};

export type A2aRecordMessage = {
  callerId: string;
  messageId: string;
  taskId: string;
  operation: string;
  requestHash: string;
  outcome: unknown;
  now: string;
};

export type A2aFinishTask = {
  state: TerminalTaskState;
  /** The frozen `{ summary, payload }`, or null for a task that failed or was canceled. */
  resultJson: string | null;
  /** Rows for content already written to the blob store; `task_id` is the finished task. */
  artifacts: readonly Omit<A2aArtifactRow, "task_id">[];
  now: string;
};

/** A task deleted with its rows: whose it was and which artifact content to remove. */
export type A2aRemovedTask = {
  owner: OwnerScope;
  taskId: string;
  artifacts: A2aArtifactRow[];
};

/**
 * A2A tasks, contexts, message tombstones and artifact rows behind one interface. Every method is
 * async and takes the owner scope first; a row another owner wrote is invisible, as if it did not
 * exist. Artifact bytes are not here: rows carry the blob key their content was written under.
 */
export interface A2aStorePort {
  /**
   * Returns the context id: `contextId` when given (created for this caller if new), else a new
   * one. Throws when `contextId` belongs to a different caller.
   */
  ensureContext(owner: OwnerScope, callerId: string, contextId: string | undefined, now: string): Promise<string>;
  getMessage(owner: OwnerScope, callerId: string, messageId: string): Promise<MessageRecord | undefined>;
  recordMessage(owner: OwnerScope, message: A2aRecordMessage): Promise<void>;
  getTaskBySubmissionKey(owner: OwnerScope, submissionKey: string): Promise<A2aTaskRow | undefined>;
  /** Creates a task in state `submitted`. */
  createTask(owner: OwnerScope, task: A2aCreateTask): Promise<A2aTaskRow>;
  getTask(owner: OwnerScope, taskId: string): Promise<A2aTaskRow | undefined>;
  /** Oldest first; only the context's tasks when `contextId` is given. */
  listTasksForCaller(owner: OwnerScope, callerId: string, contextId: string | undefined): Promise<A2aTaskRow[]>;
  getArtifact(owner: OwnerScope, taskId: string, artifactId: string): Promise<A2aArtifactRow | undefined>;
  listArtifacts(owner: OwnerScope, taskId: string): Promise<A2aArtifactRow[]>;
  /**
   * Moves a task that is not yet terminal to a terminal state, storing its result and artifact
   * rows, in one write. Returns false, writing nothing, when the task is missing or already
   * terminal: a task finishes exactly once.
   */
  finishTask(owner: OwnerScope, taskId: string, finish: A2aFinishTask): Promise<boolean>;
  hasTasksForCaller(owner: OwnerScope, callerId: string): Promise<boolean>;
  countNonterminal(owner: OwnerScope, callerId: string): Promise<number>;
  /** Deletes the run's tasks with their messages and artifact rows. */
  deleteTasksForRun(owner: OwnerScope, runId: string): Promise<A2aRemovedTask[]>;
  /**
   * Host-wide retention, shared by every owner like the rest of retention: deletes terminal tasks
   * last updated before `terminalCutoff` (with their messages and artifact rows), then message
   * tombstones created before `messageCutoff`.
   */
  pruneExpired(terminalCutoff: string, messageCutoff: string): Promise<{ removedTasks: A2aRemovedTask[]; removedMessages: number }>;
}
