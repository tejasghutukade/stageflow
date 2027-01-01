// Public entry `stageflow/kernel`: the kernel interfaces, their in-memory
// implementations and the helpers another implementation needs. No Host wiring.
// Changing an interface here is a breaking change (docs/kernel-interfaces.md).

export {
  ownerScope,
  sameOwner,
  LOCAL_OWNER,
  OwnerScopeError,
  type OwnerScope,
} from "../owner/ownerScope.js";

export {
  parseBlobKey,
  parseObjectKey,
  blobKeySegments,
  keyUnderPrefix,
  pageKeys,
  compareKeys,
  BlobStoreError,
  BLOB_KEY_MAX_BYTES,
  BLOB_LIST_DEFAULT_LIMIT,
  type BlobKey,
  type BlobErrorCode,
} from "../blobs/blobKey.js";
export { readBlobBytes, type BlobStore, type BlobBody, type BlobHead } from "../blobs/blobStore.js";
export { MemoryBlobStore } from "../blobs/memoryBlobStore.js";

export {
  RunEventStoreError,
  validateNewEvents,
  checkAppendRules,
  normalizeReadOptions,
  type RunEventStore,
  type RunEventStoreErrorCode,
} from "../engine/eventStore.js";
export {
  RUN_EVENT_VERSION,
  runEventSchema,
  isIsoUtc,
  type RunEvent,
  type RunEventType,
  type StoredRunEvent,
  type NewRunEvent,
} from "../engine/events.js";
export { MemoryRunEventStore, createMemoryRunEventStore, type MemoryRunEventStoreRuns } from "../engine/memoryRunEventStore.js";

export {
  CatalogChannelError,
  LATEST_CHANNEL,
  assertSettableChannel,
  channelTargetKey,
  compareChannelNames,
  revisionStorageFailed,
  type CatalogChannelErrorCode,
  type ChannelRecord,
  type ChannelRevision,
  type ChannelTarget,
  type RevisionStore,
} from "../catalog/revisionStore.js";
export { MemoryRevisionStore, type AgentRevisionLookup } from "../catalog/memoryRevisionStore.js";
export type { PipelineRevision, RevisionSources } from "../catalog/revision.js";
export type { CatalogDefinitionStore } from "../catalog/definitionStore.js";
export { MemoryCatalogDefinitionStore } from "../catalog/memoryDefinitionStore.js";
export {
  catalogPath,
  CatalogSourceError,
  type CatalogPath,
  type CatalogSourceErrorCode,
} from "../config/catalogSource.js";

export {
  HostConfigStoreError,
  type HostConfigKey,
  type HostConfigStore,
  type HostConfigStoreErrorCode,
} from "../config/hostConfigStore.js";
export { MemoryHostConfigStore } from "../config/memoryHostConfigStore.js";
export {
  isMcpGrantConflict,
  McpGrantStoreError,
  type McpGrantStore,
  type McpGrantStoreErrorCode,
} from "../config/mcpGrantStore.js";
export { MemoryMcpGrantStore } from "../config/memoryMcpGrantStore.js";
export { MailboxStoreError, type MailboxStore, type MailboxStoreErrorCode } from "../email/mailboxStore.js";
export { MemoryMailboxStore } from "../email/memoryMailboxStore.js";
export {
  SendLedgerStoreError,
  sendRecordPrunable,
  type SendError,
  type SendKey,
  type SendKind,
  type SendLedgerScope,
  type SendLedgerStore,
  type SendLedgerStoreErrorCode,
  type SendOutcome,
  type SendRecord,
  type SendReservation,
  type SendReservationResult,
} from "../sends/sendLedgerStore.js";
export { MemorySendLedgerStore } from "../sends/memorySendLedgerStore.js";

export {
  TIMER_KINDS,
  type TimerStore,
  type TimerKind,
  type TimerRecord,
  type ClaimedTimer,
} from "../timers/timerStore.js";
export { MemoryTimerStore } from "../timers/memoryTimerStore.js";

export {
  INBOUND_EVENT_STALE_AFTER_MS,
  INBOUND_EVENT_RETENTION_MS,
  inboundResultReleasesClaim,
  MemoryInboundEventStore,
  type InboundEventStore,
  type InboundResult,
  type InboundClaim,
  type InboundClaimInput,
} from "../inbound/inboundEventStore.js";

export type { RunQueue, QueueEntry, ClaimSkip, ClaimedEntry, ReleaseOutcome } from "../runtime/runQueue.js";
export { LocalRunQueue } from "../runtime/localRunQueue.js";

export {
  SecretSourceError,
  type SecretSource,
  type SecretChange,
  type SecretNamespace,
  type SecretSourceErrorCode,
} from "../secrets/secretSource.js";
export { MemorySecretSource } from "../secrets/memorySecretSource.js";

export {
  ModelAccessError,
  type ModelAccess,
  type ModelPurpose,
  type OpenModelRuntimeInput,
  type ModelAttribution,
} from "../models/modelAccess.js";

export {
  toolExecTimeoutError,
  type ToolExecutor,
  type ToolWorkspace,
  type ToolExecInput,
  type ToolSpawnInput,
  type ToolProcess,
  type ToolProcessExit,
  type ToolAccessMode,
  type ExecResult,
} from "../toolExecutor/types.js";
export { createRefusingToolExecutor } from "../toolExecutor/refusing.js";

export {
  WorkspaceSnapshotError,
  type WorkspaceSnapshots,
  type WorkspaceSnapshotErrorCode,
} from "../toolExecutor/workspaceSnapshots.js";
export { MemoryWorkspaceSnapshots } from "../toolExecutor/memoryWorkspaceSnapshots.js";

export type {
  AgentStorePort,
  AppendRevisionInput,
  DefinitionStatePatch,
  SessionPatch,
  TurnFinishPatch,
  DeliveryPatch,
  ApprovalDecisionPatch,
  StartTurnInput,
  StartedTurn,
  CommitTurnFinishInput,
  CommitApprovalDecisionInput,
} from "../agents/storePort.js";
export type {
  AgentDefinitionRow,
  AgentRevision,
  AgentRevisionMeta,
  AgentSession,
  AgentSessionListItem,
  AgentMessage,
  AgentTurn,
  AgentDelivery,
  AgentSpan,
  AgentApproval,
  AgentEvalScore,
  SessionQuery,
  SessionStats,
} from "../agents/store.js";
export { MemoryAgentStore } from "../agents/memoryStore.js";
export { indexDeclaredDeliverables, withDeclaredArtifactIndex } from "../artifacts/indexDeclared.js";
export {
  MemoryAuthorSessionStore,
  createFileAuthorSessionStore,
  type AuthorSessionStorePort,
  type AuthorSessionRecord,
  type AuthorSessionMessage,
} from "../agents/authorSessionStore.js";

export { MemoryDraftStore, type DraftKind, type DraftRecord, type DraftStorePort } from "../drafts/draftStore.js";
export { createFileDraftStore } from "../drafts/fileDraftStore.js";
export {
  InMemoryMemoryStore,
  createFileMemoryStore,
  type MemoryStorePort,
  type MemoryCard,
  type MemoryText,
} from "../memory/store.js";
export type { MemoryMeta } from "../memory/errors.js";
export type { IdentityStorePort, IdentityAccess } from "../identity/storePort.js";
export { MemoryIdentityStore } from "../identity/memoryStore.js";
// Identity rules: admission, sessions, grants, narrowing, step-up and revocation over a store's own tables.
// MemoryIdentityStore and SqliteIdentityStore run on these same rules.
export { createIdentityStore } from "../identity/identityStoreBase.js";
export type * from "../identity/identityTables.js";
export {
  MemoryIdentitySettingsStore,
  parseIdentitySettings,
  type IdentitySettings,
  type IdentitySettingsStore,
} from "../identity/runtime.js";

export type * from "../artifacts/storePort.js";
export { listRunPublishedFiles, readRunPublishedFile, type RunPublishedFile } from "../artifacts/runFiles.js";
export {
  MemoryArtifactStore,
  type MemoryArtifactInput,
  type MemoryVersionInput,
  type MemoryArtifactStoreOptions,
} from "../artifacts/memoryStore.js";
// Artifact rules: what an artifact store decides about its own rows. MemoryArtifactStore and
// SqliteArtifactStore use these same functions.
export {
  pairKey,
  successfulSnapshots,
  liveRefreshState,
  reconcileLiveSnapshots,
  type LiveSnapshotRow,
  type LiveStatusColumns,
} from "../artifacts/liveSnapshots.js";
export { argsHash, type LiveBinding, type LiveBindingSet } from "../artifacts/manifest.js";
export { loadStoredLiveBindings } from "../artifacts/htmlManifest.js";
export { storedProjectMatches, type ProjectRef } from "../artifacts/projectIdentity.js";
export {
  artifactSearchTerms,
  ARTIFACT_SEARCH_OPERATORS,
  ARTIFACT_SEARCH_MAX_TERMS,
  ARTIFACT_SEARCH_MAX_TERM_CHARS,
} from "../artifacts/searchTerms.js";
export {
  artifactOwnerKey,
  artifactOwnerMatches,
  ownerColumns,
  ownerFromRow,
  ownerSearchText,
  ownerSubstringMatches,
  ownerSubstringText,
  type ArtifactOwner,
  type OwnerColumns,
} from "../artifacts/owners.js";
export type { ArtifactRow, ArtifactStatus, ArtifactExpiredReason } from "../artifacts/record.js";

export type * from "../runstore/port.js";
export { MemoryRunStore } from "../runstore/memoryRunStore.js";
export {
  RunSubmissionExistsError,
  type RunSubmission,
  type RunSubmissionRecord,
} from "../runstore/submission.js";
// Run projection: what `readRun` and `listRuns` return, built from a store's rows.
// MemoryRunStore and SqliteRunStore use these same functions.
export {
  projectRunDetail,
  projectRunSummary,
  orderStageSnapshots,
  overlayPlannedStages,
  projectRunBindingCompact,
  projectRunBindingDetail,
  projectFeedbackHistory,
  type FeedbackHistoryRows,
  type FeedbackProjectionInput,
} from "../runstore/runProjection.js";
export {
  projectStageSnapshot,
  buildStageSnapshotFromStore,
  latestStageExecution,
  mergeStageExecutionUsage,
  type StageSnapshotRows,
  type BuildStageSnapshotOptions,
} from "../runstore/stageSnapshot.js";
export {
  nextFinishedAt,
  isRunClockTerminal,
  RUN_CLOCK_TERMINAL_STATUSES,
  type FinishedAtDecision,
  type RunClockStatus,
  type RunClockTerminalStatus,
} from "../runstore/runStatusClock.js";
// Indexed artifact expiry: the date a RunStore stamps when a run finishes.
// MemoryRunStore and SqliteRunStore use these same functions.
export { indexedExpiresAt, stampIndexedExpiresAt } from "../runstore/indexedExpiry.js";
export {
  retentionWindowsFromEnv,
  DEFAULT_RETENTION_WINDOWS,
  type RetentionWindows,
  type StatusRetentionWindow,
} from "../runstore/retention.js";
export { parsePipelineDagSnapshot, linearCompatDagSnapshot } from "../runstore/pipelineDagSnapshot.js";
export { normalizeCatalogPath, normalizeProjectRoot, registrationsToRemove } from "../runstore/normalizeCatalogPath.js";
export { newRunId } from "../runstore/runId.js";

export type { EvalStorePort, EvalScope } from "../evals/storePort.js";
export type * from "../evals/storeTypes.js";
export { EvalStoreError } from "../evals/storeError.js";
export { EVAL_LIMITS, type EvalErrorCode } from "../evals/constants.js";
export { BUCKET_TAG_PREFIX } from "../evals/triage/constants.js";
export type { SuggestionInput, SuggestionRow } from "../evals/triage/types.js";
export { MemoryEvalStore, type MemoryEvalStoreOptions } from "../evals/memoryStore.js";

export type {
  FunctionStorePort,
  FunctionDefinitionRow,
  FunctionDefinitionPatch,
  FunctionInvocationPrune,
  FunctionPin,
  FunctionPinScope,
  FunctionRevision,
  FunctionRevisionInput,
  FunctionRevisionMeta,
  FunctionRevisionSource,
} from "../functions/storePort.js";
export type { FunctionInvocationView, FunctionInvocationKind, FunctionInvocationStatus } from "../functions/history.js";
export { MemoryFunctionStore } from "../functions/memoryStore.js";

export type {
  A2aStorePort,
  A2aTaskRow,
  A2aArtifactRow,
  A2aCreateTask,
  A2aFinishTask,
  A2aRecordMessage,
  A2aRemovedTask,
  MessageRecord as A2aMessageRecord,
  PinnedPublication as A2aPinnedPublication,
  TaskKind as A2aTaskKind,
  TaskState as A2aTaskState,
  TerminalTaskState as A2aTerminalTaskState,
} from "../a2a/storePort.js";
export { MemoryA2aStore } from "../a2a/memoryStore.js";

export type {
  EmailTriggerStorePort,
  EmailTriggerRule,
  EmailDispatch,
  StoredEmailDispatch,
  EmailEvaluation,
} from "../email/triggerStorePort.js";
export type { EmailReceivedEvent } from "../email/port.js";
export { MemoryEmailTriggerStore } from "../email/memoryTriggerStore.js";
