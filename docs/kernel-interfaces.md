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
| `RunStore` | `MemoryRunStore`: keeps run state in memory, with its eval rows in a `MemoryEvalStore` (`evals`) and its function rows in a `MemoryFunctionStore` (`functions`). `snapshotInto` throws, the artifact index methods do nothing, and `ensureProject` checks the folder exists, as the SQLite store does | Run, stage, attempt, feedback-loop and trigger row types in `RunStore` |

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
| `defineRunStoreConformance` | `RunStoreFixture`: the store plus an optional `dispose`. Covers runs, stages and attempts, gates, lists, feedback loops, fork generations, triggers, delete and retention. Not the eval rows (`defineEvalStoreConformance`), the artifact index methods or `snapshotInto` |
| `defineSecretSourceConformance` | `SecretSourceFixture` |
| `defineTimerStoreConformance` | `TimerStore` |
| `defineWorkspaceSnapshotsConformance` | `WorkspaceSnapshots`, given a scratch folder; a third argument says what the implementation keeps (`copiesContent`, `discardInvalidatesRestore`, `keepsModes`) |

## Stability

`stageflow/kernel` and `stageflow/conformance` follow semver like the rest of the package. Changing an interface, including adding a required method, is a breaking change for other implementations. The changelog line for that release says so. A suite that gains a check for behaviour an interface already promised is not a breaking change, but it can fail an implementation that relied on undocumented behaviour; the changelog names the suite.

## See also

- [Architecture](architecture.md): where each interface sits in the Host
- [Run events](engine-events.md): the run event log behind `RunEventStore`
- [Catalog revisions](catalog-revisions.md): what `RevisionStore` keeps
