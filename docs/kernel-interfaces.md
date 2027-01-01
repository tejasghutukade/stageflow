# Kernel interfaces and conformance suites

Added in Stageflow **0.73.29**.

Stageflow reaches storage, queues, secrets, models and workspaces through a small set of interfaces, called the kernel. The package publishes them so you can build another implementation, for example one backed by a different database, object store or queue. You test it with the same suites Core runs against its own implementations.

Two package entries carry them. To start a Host on your implementations, see [Embedding a Host](embedding-a-host.md) (`stageflow/host`).

| Entry | What it has |
|-------|-------------|
| `stageflow/kernel` | The interfaces, their in-memory implementations, and the helpers an implementation needs. No Host wiring |
| `stageflow/conformance` | One `define*Conformance` function per interface. Each registers a [Vitest](https://vitest.dev) suite |

## What `stageflow/kernel` exports

| Interface | In-memory implementation | Helpers and types |
|-----------|--------------------------|-------------------|
| `OwnerScope` | n/a | `ownerScope`, `LOCAL_OWNER`, `sameOwner`, `OwnerScopeError` |
| `BlobStore` | `MemoryBlobStore` | `parseBlobKey`, `parseObjectKey`, `blobKeySegments`, `pageKeys`, `readBlobBytes`, `BlobStoreError` |
| `RunEventStore` | `MemoryRunEventStore`, `createMemoryRunEventStore` (pass `{ runs: memoryRunStore }` so it knows the runs a `MemoryRunStore` holds; otherwise call `registerRun`) | `RunEvent`, `NewRunEvent`, `StoredRunEvent`, `runEventSchema`, `validateNewEvents`, `checkAppendRules`, `RunEventStoreError` |
| `RevisionStore` | `MemoryRevisionStore` (takes a lookup for agent revisions, since it holds no agents) | `PipelineRevision`, `RevisionSources`, `ChannelTarget`, `ChannelRecord`, `ChannelRevision`, `LATEST_CHANNEL`, `assertSettableChannel`, `channelTargetKey`, `compareChannelNames` (the byte order `listChannels` returns), `CatalogChannelError`, `revisionStorageFailed` (the `revision.storage_failed` error a store throws instead of a raw driver error) |
| `CatalogDefinitionStore` | `MemoryCatalogDefinitionStore` | `CatalogPath`, `catalogPath` (validates a path; a store must refuse one outside the project; it must keep a text of up to 50 MB), `CatalogSourceError` |
| `TimerStore` | `MemoryTimerStore` | `TimerRecord`, `ClaimedTimer`, `TIMER_KINDS` |
| `InboundEventStore` | `MemoryInboundEventStore` | `InboundClaim`, `InboundResult`, `inboundResultReleasesClaim` |
| `RunQueue` | `LocalRunQueue` | `QueueEntry`, `ClaimedEntry`, `ReleaseOutcome` |
| `HostConfigStore` | `MemoryHostConfigStore` | `HostConfigKey`, `HostConfigStoreError` (since 0.73.73): channel connections, A2A configuration, console MCP servers and email accounts, one text per owner and key ([Embedding a Host: Host configuration](embedding-a-host.md#host-configuration)) |
| `McpGrantStore` | `MemoryMcpGrantStore` | `McpGrantStoreError` (since 0.73.95): MCP sign-ins and pending sign-ins, one opaque text per owner and server name, replaced by compare-and-set |
| `SendLedgerStore` | `MemorySendLedgerStore` | `SendKey`, `SendRecord`, `SendReservation`, `SendOutcome`, `SendLedgerStoreError`, `sendRecordPrunable` (since 0.73.75): channel and email sends, so nothing is sent twice ([Embedding a Host: Sends and mailbox progress](embedding-a-host.md#sends-and-mailbox-progress)) |
| `MailboxStore` | `MemoryMailboxStore` | `MailboxStoreError` (since 0.73.75): how far each mailbox was read, one text per owner and project |
| `DraftStorePort` | `MemoryDraftStore`; `createFileDraftStore` is the files a local Host keeps | `DraftKind`, `DraftRecord` (since 0.73.90): Workshop chats and drafts, Guide threads and owners' preferences, one record per owner, kind and id ([Embedding a Host](embedding-a-host.md)) |
| `SecretSource` | `MemorySecretSource` | `SecretNamespace`, `SecretChange`, `SecretSourceError` |
| `EmailTriggerStorePort` | `MemoryEmailTriggerStore` | `EmailTriggerRule`, `EmailDispatch`, `StoredEmailDispatch`, `EmailEvaluation`, `EmailReceivedEvent` |
| `ModelAccess` | none | `OpenModelRuntimeInput` (with optional `attribution`), `ModelAttribution`, `ModelPurpose`, `ModelAccessError` |
| `ToolExecutor` | `createRefusingToolExecutor` (refuses every call) | `ToolWorkspace`, `ToolExecInput`, `ToolProcess`, `toolExecTimeoutError` |
| `WorkspaceSnapshots` | `MemoryWorkspaceSnapshots` | `WorkspaceSnapshotError` |
| `AgentStorePort` | `MemoryAgentStore` | Agent row and patch types (`AgentSession`, `AgentTurn`, `StartTurnInput`, …) |
| `ArtifactStorePort` | `MemoryArtifactStore` (takes `isEvalSession`, since it holds no agent sessions) | Artifact row and query types, and the [artifact rules](#build-an-artifact-store) a store applies to its own rows |
| `EvalStorePort` | `MemoryEvalStore` | Eval row, input and query types (`EvalRunRow`, `EvalResultWithGrades`, `CreateEvalRunInput`, `SuggestionInput`, `SuggestionRow`, …) and `EvalScope`; `EvalStoreError` (with `EvalErrorCode`), which a store must throw because the HTTP routes and MCP tools recognise that class; `EVAL_LIMITS`, `BUCKET_TAG_PREFIX` |
| `FunctionStorePort` | `MemoryFunctionStore` | Function definition, revision, pin and invocation history types (`FunctionDefinitionRow`, `FunctionRevision`, `FunctionPin`, `FunctionInvocationView`, …) |
| `A2aStorePort` | `MemoryA2aStore` | A2A task, artifact and message types (`A2aTaskRow`, `A2aArtifactRow`, `A2aFinishTask`, `A2aRemovedTask`, …). Artifact rows carry the blob key their content was written under; a row written before 0.73.40 has none and names a file in `content_path` |
| `MemoryStorePort` | `InMemoryMemoryStore`; `createFileMemoryStore(home)` is the folders a local Host keeps | `MemoryMeta`, `MemoryCard`, `MemoryText`. Storage only: Core checks ids, sizes and the card limit before a call reaches the store |
| `RunStore` | `MemoryRunStore`: keeps run state in memory, with its eval rows in a `MemoryEvalStore` (`evals`), its function rows in a `MemoryFunctionStore` (`functions`) and its A2A rows in a `MemoryA2aStore` (`a2a`). `snapshotInto` throws, the artifact index methods do nothing unless `setArtifactStore` gave it an artifact store (then run expiry and `markIndexedArtifactsExpired` write to that store), and `ensureProject` checks the folder exists, as the SQLite store does | Run, stage, attempt, feedback-loop and trigger row types in `RunStore` (`RunMeta`, `StageExecution`, `StageLogEvent`, `FeedbackLoopRecord`, …), the [run projection](#build-run-detail-and-run-summary) and the other helpers a store needs: `nextFinishedAt`, the [indexed artifact expiry](#stamp-indexed-artifact-expiry) rule, `newRunId`, `parsePipelineDagSnapshot`, `normalizeCatalogPath`, `normalizeProjectRoot`. `RunSubmissionExistsError` (with `RunSubmission`, `RunSubmissionRecord`): what `createRun` throws for a submission key already used |

## Owner scope

Every `RunStore` call that reads or writes an owner's rows takes that owner first (since 0.73.38): `readRun(owner, runId)`, `appendStageEvent(owner, runId, …)`, `listRuns(owner, filter?)`, `upsertTrigger(owner, input)`, `ensureProject(owner, path)` and the rest. `createRun` keeps `input.owner`; `getWorkspaceDir(runId)` only computes a path and takes no owner. A store keeps each run, trigger (with its fires and adapter state) and registered project under its owner:

- A run asked for under another owner is the same as a missing run. Calls that fail for a missing run throw `Run not found: <runId>`; the reads that answer a missing run with nothing (`readRunOrigin`, `readRunIdentity`, `listStageExecutions`, `getLatestStageExecution`, `countStageAttempts`, `listVerificationCheckResults`, `listStageEvents`, `markIndexedArtifactsExpired`) answer another owner's run the same way. `getRunBySubmission` and `findRunByDispatchKey` find only the owner's own runs.
- Lists (`listRuns`, `listRunStatRows`, `listRunOverviewRows`, `listInterruptedStageExecutions`, `listTriggers`, `listTriggerFires`, `listRegisteredProjects`) return only the owner's rows. Another owner's trigger reads as missing.
- Ids are unique within an owner, not across owners: two owners may each have a trigger with the same id, a run with the same dispatch key, a submission with the same key and the same registered project path, and neither sees or changes the other's. A trigger's fires and adapter state belong to the owner that wrote them.
- Host sweeps that need every owner call methods whose names say so, so a database store can run them under a separate, narrower role: `listRunsAllOwners(filter?)`, `listInterruptedStageExecutionsAllOwners()` and `listRegisteredProjectsAllOwners()` (every owner's registered project roots, for agent schedules and public web chat) return `OwnedRow<T>` items (`{ owner, row }`), and `readRunOwnerAllOwners(runId)` returns the owner of a run the Host knows only by id (browser session and profile-lock sweeps, and the HTTP and MCP guard that answers another owner's run as not found before a route's own checks).

The store keeps each owner's registrations apart, the same path included. The Host decides who may register what (an owner other than the Host owner cannot register over another's folder), and reads who registered a root through `listRegisteredProjectsAllOwners` to decide whose its agent, function and channel files are: the one owner who registered it, or nobody when several did ([Embedding a Host: Agents of several owners](embedding-a-host.md#agents-of-several-owners)).

`defineRunStoreConformance` checks every call that takes a run id under the wrong owner, and the lists and sweeps.

`AgentStorePort` is owner first too, except for public web chat link claims, which are Host-wide: `claimWebChatSlug(claim)` keeps the first claim on a slug across every owner and project and returns the claim that holds it (atomic: two concurrent claims never both win), `getWebChatSlugClaim(slug)` reads it, and `releaseWebChatSlug(owner, projectKey, agentId, slug)` gives it up only for the agent that holds it. `defineAgentStoreConformance` checks all three.

## Build run detail and run summary

`RunStore.readRun` returns a `RunDetail` and `listRuns` returns `RunSummary` items: stage snapshots, the pipeline track, waiting prompts, the failed stage, the active feedback loop and costs. `stageflow/kernel` exports the functions Core's stores build them with (added in 0.73.37). Another store reads its rows and passes them in; it does not copy the logic. `MemoryRunStore` and the SQLite store call the same functions, and `defineRunStoreConformance` checks that `readRun` and `listRuns` equal this projection of the store's own rows.

| Function | Takes | Returns |
|----------|-------|---------|
| `projectStageSnapshot` | `StageSnapshotRows`: the stage's execution rows (`StageExecution[]`, one per attempt), the latest attempt's events, its envelope (else the stage's), and its artifact names | `StageSnapshot` |
| `latestStageExecution` | `StageExecution[]` | The row with the highest attempt, or `null` |
| `buildStageSnapshotFromStore` | A `RunStore`, the run's owner, run id, stage id and workspace folder; optional `listArtifacts(stageId, attempt)` when artifacts are not on local disk | `StageSnapshot`, read through the store's own methods |
| `orderStageSnapshots` | The DAG snapshot's `stage_ids` and the snapshots | Snapshots in DAG order, with a pending snapshot for each stage that has no rows yet |
| `projectFeedbackHistory` | `FeedbackHistoryRows`: the run's loops and fork generations (oldest first), replays and replay stage passes (any order) | `{ feedback_loops, active_feedback_loop? }` |
| `projectRunSummary` | `RunMeta`, the ordered stage snapshots, `{ active_feedback_loop }` | `RunSummary` |
| `projectRunDetail` | `RunMeta`, the stage snapshots, the task YAML, the DAG snapshot (or `null`) and the feedback history | `RunDetail` |
| `nextFinishedAt` | The next status, the stored `finished_at` and now | Whether to stamp, keep or clear `finished_at` |
| `newRunId` | Nothing | A new run id |
| `parsePipelineDagSnapshot` | A stored DAG snapshot (parsed JSON) | `RunPipelineDagSnapshot`, or `null` when it is not one |
| `normalizeCatalogPath`, `normalizeProjectRoot` | A path | The absolute path a store keeps: `normalizeCatalogPath` for the pipeline, task and project paths `createRun` stores and the `listRuns` pipeline filter; `normalizeProjectRoot` (symlinks resolved) for `ensureProject` |

A run with a DAG snapshot lists the stages in `pipeline_dag.stage_ids`; one without (or with an empty `stage_ids`) lists the stages it has rows for, in stage id order. The kernel also exports the smaller pieces these functions use: `overlayPlannedStages`, `projectRunBindingCompact`, `projectRunBindingDetail`, `mergeStageExecutionUsage`, `linearCompatDagSnapshot`, `isRunClockTerminal` and `RUN_CLOCK_TERMINAL_STATUSES`. A database store, for example:

```ts
import {
  latestStageExecution,
  orderStageSnapshots,
  projectFeedbackHistory,
  projectRunDetail,
  projectStageSnapshot,
  type OwnerScope,
  type RunDetail,
} from "stageflow/kernel";

async function readRun(owner: OwnerScope, runId: string): Promise<RunDetail> {
  const meta = await readRunMetaRow(owner, runId); // your rows, as RunMeta; throws Run not found for another owner's run
  const dagIds = meta.pipeline_dag?.stage_ids ?? [];
  // An empty stage_ids counts as no DAG: list the stages that have rows, by stage id.
  const stageIds = dagIds.length > 0 ? dagIds : await stageIdsWithRows(runId);
  const snapshots = await Promise.all(
    stageIds.map(async (stageId) => {
      const executions = await executionRows(runId, stageId);
      const latest = latestStageExecution(executions);
      return projectStageSnapshot({
        stageId,
        executions,
        events: await eventRows(runId, stageId, latest?.attempt),
        envelope: latest?.envelope ?? (await stageEnvelope(runId, stageId)),
        artifacts: await artifactNames(runId, stageId, latest?.attempt ?? 1),
      });
    }),
  );
  const stages = dagIds.length > 0 ? orderStageSnapshots(dagIds, snapshots) : snapshots;
  const feedback = projectFeedbackHistory(await feedbackRows(runId));
  return projectRunDetail(meta, stages, await taskYaml(runId), meta.pipeline_dag ?? null, feedback);
}
```

## Stamp indexed artifact expiry

When a run finishes, its indexed artifacts get an `expires_at`: the run's `finished_at` plus the purge window for its status (30 days for `succeeded`, 90 for `failed` and `cancelled`; `STAGEFLOW_PURGE_<STATUS>_MS` overrides each). `stageflow/kernel` exports the rule Core's stores use (added in 0.73.45), so another store stamps the same date without copying it.

| Export | Takes | Returns |
|--------|-------|---------|
| `indexedExpiresAt` | The run status, its `finished_at` and an optional env (default `process.env`) | The ISO expiry, or `null` when the status is not terminal or there is no `finished_at` |
| `stampIndexedExpiresAt` | An `ArtifactStorePort`, the owner, run id, status, `finished_at` and an optional env | Calls the artifact store's `stampIndexedExpiry` with that date; rows that already have one keep it |
| `retentionWindowsFromEnv` | An optional env | `RetentionWindows`: the slim and purge windows per terminal status, defaults plus env overrides |
| `DEFAULT_RETENTION_WINDOWS` | | The default `RetentionWindows` |

A `RunStore` that implements `setArtifactStore` must stamp the expiry when `updateRunStatus` (or `tryUpdateRunStatus`) sets a terminal status, that is when `nextFinishedAt` returns `stamp`. A stamp failure is logged and does not fail the status update, as `MemoryRunStore` and the SQLite store do:

```ts
const decision = nextFinishedAt({ nextStatus: status, currentFinishedAt: meta.finished_at, now: new Date().toISOString() });
// ... write the status and finished_at ...
if (decision.action === "stamp" && artifacts !== undefined) {
  try {
    await stampIndexedExpiresAt(artifacts, owner, runId, status, decision.finishedAt);
  } catch (error) {
    console.error(`updateRunStatus ${runId}: artifact index update failed`, error);
  }
}
```

A store that prefers to stamp in its own transaction calls `indexedExpiresAt` and writes the date with its artifact store's `stampIndexedExpiry`. `defineRunStoreConformance` checks the stamp for a store that implements `setArtifactStore`; a store that leaves it out skips that case, and its finished runs' artifacts never expire.

## Build an artifact store

`ArtifactStorePort` keeps artifact rows. The store also decides a few things about those rows: which live snapshots a new version keeps, the live status, whether a stored project or artifact owner matches, and how search text becomes terms. `stageflow/kernel` exports the functions Core's stores make those decisions with (since 0.73.39). `MemoryArtifactStore` and the SQLite store call the same functions. Another store calls them too, rather than copying them.

| Function | Port methods that use it | Decides |
|----------|--------------------------|---------|
| `reconcileLiveSnapshots({ snapshots, bindings, previousManifestJson })` | `commitVersion` | Which snapshots the new version keeps (`keep`), and the live status columns to write (`live`) |
| `liveRefreshState(rows, bindings, failed?)` | `storeRefresh`, `forceRefreshTerminal` | The live status and `last_refreshed_at` the snapshots add up to |
| `successfulSnapshots`, `pairKey`, `argsHash` | | The `ok` snapshots of a binding's default arguments; the key of one snapshot |
| `loadStoredLiveBindings(manifestJson)` | `forceRefreshTerminal` | The live bindings of a stored manifest |
| `storedProjectMatches(stored, { id, path })` | `storeRefresh`, `storeVariantSnapshot` | Whether a stored project id still names the refresh's project. A row of another project reads as `missing` |
| `artifactOwnerMatches(row, owner)` | `findArtifacts`, `locateContent`, `findSavedArtifact`, an `owner` filter | Whether a row belongs to an artifact owner |
| `ownerSubstringMatches(row, value)` | A `substring` owner filter | Match against `ownerSubstringText(row)`, ignoring the case of A to Z only |
| `ownerSearchText(row)` | `search`, `writeIndexedAttempt` | The owner text a row is searched by |
| `artifactSearchTerms(text)` | `search` | The terms of a query (see below) |

Facts that belong to other stores come in as inputs; an artifact store never reads another store's tables:

- **Run status.** `listIndexedRepairBatch` returns available indexed rows of every run, in key order. The retention sweep reads each run's status from the `RunStore` (`readRunIdentity`). It skips rows of runs still going and expires rows whose run is gone.
- **Eval sessions.** Rows created in an eval session never appear in lists, search or `findArtifacts`. The store learns which sessions are eval sessions from whoever builds it: `MemoryArtifactStore` takes `isEvalSession(sessionId)`, and the conformance suite calls the harness's `markEvalSession`. Core's SQLite store is the one exception. It shares a database with the agent store and reads `agent_sessions` in the same query, so list and search paging stay in SQL.

**Search.** `search` parses `text` with `artifactSearchTerms`: operators (`AND`, `OR`, `NOT`, `NEAR`) are dropped and at most 16 terms are kept. With no terms, the answer is `{ rows: [], total: 0 }`. A row matches only when every term matches it. A term matches a whole word of the title, description, tags, summary, owner search text or the body the last write gave, and the last term also matches a word it begins (`rep` matches `report`). The id and the middle of a word do not match. Words are split and folded as SQLite FTS5 `unicode61 remove_diacritics 2` does: `_` and most marks, such as Indic vowel signs, separate words, case is ignored, and accents are ignored on Latin letters only. Core's SQLite store is looser for expired rows, and for every row while its full-text index is unavailable: a term then matches anywhere in those fields (no body) or in the id, ignoring the case of A to Z only: accents and the case of other letters count. A `substring` owner filter searches the owner columns, not the owner key, and ignores the case of A to Z only. Ranking is the store's own. It must stay stable from one page to the next, so pages neither repeat nor skip a row. `defineArtifactStoreConformance` checks these rules. Published inventory counts distinct keys from `listStoredVersions`. Optional `countIndexedArtifacts` counts non-deleted `origin = indexed` rows.

A publish of a run's file passes `AttemptPublishInput.path`. Keep one row per run and path, the latest publish, unchanged republishes included, and serve it from `listRunFiles`. Mark the version it names with `runFile` in `listVersionsForPrune`, drop the row with its version or artifact, and drop a run's rows in `expireIndexedRun` for `run_deleted` and `run_purged`. `listRunPublishedFiles` and `readRunPublishedFile` read those rows and the content for a run store or a Host (since 0.73.81).

## Build an identity store

`IdentityStorePort` keeps consumer identity: people, sessions, grants, sign-ins and step-up links. Deciding who is admitted, what a session may do and when it ends is access control, so a store does not write those rules. `createIdentityStore` (since 0.73.64) runs them over the store's own tables. `MemoryIdentityStore` and the SQLite store run on the same rules.

```ts
import { createIdentityStore, type IdentityRows, type IdentityTables } from "stageflow/kernel";

class MyTables implements IdentityTables {
  async claimWorkspace(owner: string, workspaceId: string) { /* record the pair; false to refuse it */ return true; }
  read(owner, workspace, fn) { /* run fn over one committed state */ }
  transaction(owner, workspace, fn) { /* lock the owner and workspace, run fn, then commit or roll back */ }
  async close() { /* release the connection */ }
}

const store = createIdentityStore(new MyTables()); // a second argument replaces Date.now
```

`read` and `transaction` give `fn` the rows to use: `IdentityRowReads`, and `IdentityRows`, which adds the writes. Row methods only find, insert, change and delete rows. Every `insert` and `upsert` takes the new row as one object with named fields. Each call on the store is one `read` or one `transaction`, after one `claimWorkspace`. The comments on those types are the contract. The parts that matter most:

- **Transactions of one owner and workspace run one at a time.** The rules read, decide and then write. If a `revoke` could commit between the read and the write, a revoked session could still be bound or passed to a sub-agent. Take one exclusive lock per owner and workspace, held until the commit, before calling `fn`, and make sure `fn` reads what the last holder committed. In PostgreSQL that is a transaction at `READ COMMITTED` whose first statement is `pg_advisory_xact_lock` on a hash of the two ids. Snapshot isolation is not enough. `SERIALIZABLE` alone is not either: it can commit a `bind` after a `revoke` that finished first.
- **Nothing else runs inside an open transaction.** On a pool, use one connection for the whole of `fn`. On a single shared connection, queue the calls, as the SQLite store does.
- **A failure rolls back.** When `fn` rejects, keep none of its writes and reject with the same error. `fn` touches nothing but its rows, so a store may roll back and call it again.
- **`insertReplay` answers `false`** for an assertion already recorded, and must not fail the transaction: in PostgreSQL, `ON CONFLICT DO NOTHING` and the row count. The rules turn it into a `ConsumerAccessError` with the code `identity.replayed`. Web chat and token admission still answer `identity.verification_required`.
- **`claimWorkspace` decides which workspaces the store holds.** Core's stores hold one each: a SQLite file belongs to the first workspace that used it, whichever owner asks. A store for several owners can accept a workspace for each, or any number.

`onChange` listeners run after the commit, and hear only the changes made through the same store object.

`defineIdentityStoreConformance` runs the rules over your tables, with calls that overlap: one step-up token, one OIDC state and one assertion used several times at once, and a revoke racing a `bind` and a narrowed session. Overlap depends on timing, so a pass is evidence, not proof. The lock is what makes it safe.

## Run a suite

Install Vitest next to Stageflow. It is an optional peer dependency, used only by `stageflow/conformance`. The main `stageflow` entry and `stageflow/kernel` load without it.

```bash
npm install --save-dev vitest
```

Call a `define*Conformance` function at the top level of a test file. It takes a name and a factory that returns a fresh implementation for each test:

```ts
// blobStore.conformance.test.ts
import { defineBlobStoreConformance } from "stageflow/conformance";
import { MyBlobStore } from "./myBlobStore.js";

defineBlobStoreConformance("my store", () => new MyBlobStore());
```

Suites whose implementation holds resources take a fixture with an optional `dispose`, which the suite calls after each test: `defineA2aStoreConformance`, `defineCatalogDefinitionStoreConformance`, `defineEvalStoreConformance`, `defineHostConfigStoreConformance`, `defineMailboxStoreConformance`, `defineRevisionStoreConformance`, `defineRunEventStoreConformance`, `defineRunStoreConformance`, `defineSecretSourceConformance` and `defineSendLedgerStoreConformance`. For the others, clean up in your own `afterEach` or `afterAll`.

| Function | Factory returns |
|----------|-----------------|
| `defineA2aStoreConformance` | `A2aStoreFixture`: the store plus an optional `dispose`. Covers the task lifecycle and its terminal states (a task finishes once), context threading, message tombstones, artifact rows with a blob key, run deletion, retention and owner isolation |
| `defineAgentStoreConformance` | `AgentStorePort` |
| `defineArtifactStoreConformance` | `ArtifactStoreHarness`: the store plus `seed`, which puts rows in exactly as given, and `markEvalSession`, which tells the store a session is an eval session. Either may return a promise; the suite awaits it (since 0.73.39) |
| `defineBlobStoreConformance` | `BlobStore` (optional third argument: the namespace to test, default `artifacts`) |
| `defineEmailTriggerStoreConformance` | `EmailTriggerStorePort`: rules, an evaluation recorded once with its dispatches, handled keys and owner isolation (since 0.73.63) |
| `defineEvalStoreConformance` | `EvalStoreFixture`: the store plus an optional `dispose`. Covers run numbering, progress and finish, results with grades, reviews and tags, grader versions, labels and calibrations, failure suggestions, the delete cascade, owner isolation and the owner listing Host maintenance uses |
| `defineHostConfigStoreConformance` | `HostConfigStoreFixture`: the store, two owners (`owner`, `otherOwner`), a `projectKey` for `email-accounts:`, plus an optional `dispose`. Covers every key, exact text up to 256 KB, the conflict of a stale `expected`, concurrent writers, delete and owner isolation (since 0.73.73) |
| `defineMcpGrantStoreConformance` | `McpGrantStoreFixture`: the store, two owners (`owner`, `otherOwner`), plus an optional `dispose` |
| `defineIdentityStoreConformance` | `IdentityStorePort`, given the clock (`now`) sessions and step-up links are measured on. Covers admission, replay, rollback, owner isolation and overlapping calls ([Build an identity store](#build-an-identity-store)) |
| `defineInboundEventStoreConformance` | `InboundEventStore` |
| `defineMailboxStoreConformance` | `MailboxStoreFixture`: the store, two owners (`owner`, `otherOwner`), two scopes (`scope`, `otherScope`), plus an optional `dispose`. Covers exact text, the conflict of a stale `expected`, concurrent writers and isolation (since 0.73.75) |
| `defineSendLedgerStoreConformance` | `SendLedgerStoreFixture`: the same fields. Covers four `reserve` calls at once, isolation by owner, kind, scope and account, settle, what `prune` may remove, and that `settle` and `prune` stay within one owner, kind and scope (since 0.73.75) |
| `defineRevisionStoreConformance` | `RevisionStoreFixture`: the store plus `seedAgentRevision(owner, projectKey, agentId, revision)`, which stores an agent revision a channel can point at (since 0.73.30) |
| `defineCatalogDefinitionStoreConformance` | `CatalogDefinitionStoreFixture`: the store plus an optional `dispose`. Covers put, get, list, delete, owner and project isolation, and a 5 MB dataset |
| `defineRunEventStoreConformance` | `RunEventStoreFixture`: the store plus `createRun(owner, runId)` |
| `defineRunQueueConformance` | `RunQueue`, given the clock (`now`) leases are measured on |
| `defineRunStoreConformance` | `RunStoreFixture`: the store plus an optional `dispose`. Covers runs, stages and attempts, gates, lists, the run projection, feedback loops, fork generations, triggers, delete and retention, and [owner scope](#owner-scope) on every call that takes a run id. Not the eval rows (`defineEvalStoreConformance`), the artifact index methods or `snapshotInto` |
| `defineSecretSourceConformance` | `SecretSourceFixture` |
| `defineTimerStoreConformance` | `TimerStore` |
| `defineWorkspaceSnapshotsConformance` | `WorkspaceSnapshots`, given a scratch folder; a third argument says what the implementation keeps (`copiesContent`, `discardInvalidatesRestore`, `keepsModes`) |

## Stability

`stageflow/kernel` and `stageflow/conformance` follow semver like the rest of the package. Changing an interface, including adding a required method, is a breaking change for other implementations. The changelog line for that release says so. A suite that gains a check for behaviour an interface already promised is not a breaking change, but it can fail an implementation that relied on undocumented behaviour; the changelog names the suite.

## See also

- [Architecture](architecture.md): where each interface sits in the Host
- [Run events](engine-events.md): the run event log behind `RunEventStore`
- [Catalog revisions](catalog-revisions.md): what `RevisionStore` keeps
