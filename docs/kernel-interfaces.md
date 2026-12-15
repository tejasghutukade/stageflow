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
| `RevisionStore` | `MemoryRevisionStore` (takes a lookup for agent revisions, since it holds no agents) | `PipelineRevision`, `RevisionSources`, `ChannelTarget`, `ChannelRecord`, `ChannelRevision`, `LATEST_CHANNEL`, `assertSettableChannel`, `channelTargetKey`, `CatalogChannelError` |
| `TimerStore` | `MemoryTimerStore` | `TimerRecord`, `ClaimedTimer`, `TIMER_KINDS` |
| `InboundEventStore` | `MemoryInboundEventStore` | `InboundClaim`, `InboundResult`, `inboundResultReleasesClaim` |
| `RunQueue` | `LocalRunQueue` | `QueueEntry`, `ClaimedEntry`, `ReleaseOutcome` |
| `SecretSource` | none | `SecretNamespace`, `SecretSourceError` |
| `ModelAccess` | none | `OpenModelRuntimeInput`, `ModelPurpose`, `ModelAccessError` |
| `ToolExecutor` | `createRefusingToolExecutor` (refuses every call) | `ToolWorkspace`, `ToolExecInput`, `ToolProcess`, `toolExecTimeoutError` |
| `WorkspaceSnapshots` | `MemoryWorkspaceSnapshots` | `WorkspaceSnapshotError` |
| `AgentStorePort` | `MemoryAgentStore` | Agent row and patch types (`AgentSession`, `AgentTurn`, `StartTurnInput`, …) |
| `ArtifactStorePort` | `MemoryArtifactStore` | Artifact row and query types |
| `EvalStorePort` | `MemoryEvalStore` | Eval row, input and query types (`EvalRunRow`, `EvalResultWithGrades`, `CreateEvalRunInput`, …) and `EvalScope` |
| `FunctionStorePort` | `MemoryFunctionStore` | Function definition, revision, pin and invocation history types (`FunctionDefinitionRow`, `FunctionRevision`, `FunctionPin`, `FunctionInvocationView`, …) |
| `RunStore` | `MemoryRunStore`: keeps run state in memory, with its eval rows in a `MemoryEvalStore` (`evals`) and its function rows in a `MemoryFunctionStore` (`functions`). `snapshotInto` throws, the artifact index methods do nothing, and `ensureProject` checks the folder exists, as the SQLite store does | Run, stage, attempt, feedback-loop and trigger row types in `RunStore` (`RunMeta`, `StageExecution`, `StageLogEvent`, `FeedbackLoopRecord`, …), the [run projection](#build-run-detail-and-run-summary) and the other helpers a store needs: `nextFinishedAt`, `newRunId`, `parsePipelineDagSnapshot`, `normalizeCatalogPath`, `normalizeProjectRoot`. `RunSubmissionExistsError` (with `RunSubmission`, `RunSubmissionRecord`): what `createRun` throws for a submission key already used |

## Build run detail and run summary

`RunStore.readRun` returns a `RunDetail` and `listRuns` returns `RunSummary` items: stage snapshots, the pipeline track, waiting prompts, the failed stage, the active feedback loop and costs. `stageflow/kernel` exports the functions Core's stores build them with (added in 0.73.37). Another store reads its rows and passes them in; it does not copy the logic. `MemoryRunStore` and the SQLite store call the same functions, and `defineRunStoreConformance` checks that `readRun` and `listRuns` equal this projection of the store's own rows.

| Function | Takes | Returns |
|----------|-------|---------|
| `projectStageSnapshot` | `StageSnapshotRows`: the stage's execution rows (`StageExecution[]`, one per attempt), the latest attempt's events, its envelope (else the stage's), and its artifact names | `StageSnapshot` |
| `latestStageExecution` | `StageExecution[]` | The row with the highest attempt, or `null` |
| `buildStageSnapshotFromStore` | A `RunStore`, run id, stage id and workspace folder; optional `listArtifacts(stageId, attempt)` when artifacts are not on local disk | `StageSnapshot`, read through the store's own methods |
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
  type RunDetail,
} from "stageflow/kernel";

async function readRun(runId: string): Promise<RunDetail> {
  const meta = await readRunMetaRow(runId); // your rows, as RunMeta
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

Suites whose implementation holds resources take a fixture with an optional `dispose`, which the suite calls after each test: `defineEvalStoreConformance`, `defineRevisionStoreConformance`, `defineRunEventStoreConformance`, `defineRunStoreConformance` and `defineSecretSourceConformance`. For the others, clean up in your own `afterEach` or `afterAll`.

| Function | Factory returns |
|----------|-----------------|
| `defineAgentStoreConformance` | `AgentStorePort` |
| `defineArtifactStoreConformance` | `ArtifactStoreHarness`: the store plus `seed` and `markEvalSession`, because artifact writes are not on the port yet |
| `defineBlobStoreConformance` | `BlobStore` (optional third argument: the namespace to test, default `artifacts`) |
| `defineEvalStoreConformance` | `EvalStoreFixture`: the store plus an optional `dispose`. Covers run numbering, progress and finish, results with grades, reviews and tags, grader versions, labels and calibrations, failure suggestions, the delete cascade, owner isolation and the owner listing Host maintenance uses |
| `defineIdentityStoreConformance` | `IdentityStorePort`, given the clock (`now`) sessions and step-up links are measured on |
| `defineInboundEventStoreConformance` | `InboundEventStore` |
| `defineRevisionStoreConformance` | `RevisionStoreFixture`: the store plus `seedAgentRevision(owner, projectKey, agentId, revision)`, which stores an agent revision a channel can point at (since 0.73.30) |
| `defineRunEventStoreConformance` | `RunEventStoreFixture`: the store plus `createRun(owner, runId)` |
| `defineRunQueueConformance` | `RunQueue`, given the clock (`now`) leases are measured on |
| `defineRunStoreConformance` | `RunStoreFixture`: the store plus an optional `dispose`. Covers runs, stages and attempts, gates, lists, the run projection, feedback loops, fork generations, triggers, delete and retention. Not the eval rows (`defineEvalStoreConformance`), the artifact index methods or `snapshotInto` |
| `defineSecretSourceConformance` | `SecretSourceFixture` |
| `defineTimerStoreConformance` | `TimerStore` |
| `defineWorkspaceSnapshotsConformance` | `WorkspaceSnapshots`, given a scratch folder; a third argument says what the implementation keeps (`copiesContent`, `discardInvalidatesRestore`, `keepsModes`) |

## Stability

`stageflow/kernel` and `stageflow/conformance` follow semver like the rest of the package. Changing an interface, including adding a required method, is a breaking change for other implementations. The changelog line for that release says so. A suite that gains a check for behaviour an interface already promised is not a breaking change, but it can fail an implementation that relied on undocumented behaviour; the changelog names the suite.

## See also

- [Architecture](architecture.md): where each interface sits in the Host
- [Run events](engine-events.md): the run event log behind `RunEventStore`
- [Catalog revisions](catalog-revisions.md): what `RevisionStore` keeps
