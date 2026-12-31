# AGENTS.md

Guidance for contributors and AI coding agents working on the Stageflow repository.

## What Stageflow is

Stageflow is a runtime for **configurable multi-stage agent workflows**, with a local operator console. [Pi](https://github.com/badlogic/pi-mono) is the current agent execution backend.

- Users author **pipeline-owned YAML** (`*.pipeline.yaml`, `*.task.yaml`, optional `stageflow.yaml` manifest)
- Each stage runs in a fresh Pi agent session
- Stages hand off via typed envelopes and artifacts
- HITL gates pause for operator input; the same pipeline runs locally, in CI (`sf run --json`), via MCP when `sf ui` or `sf mcp` is running, and host-down via `sf runs`
- The orchestration layer is separated from agent execution by `StagePort`

**Stages are domain-agnostic.** Release automation, research flows, content review, SDLC, and ops runbooks are all valid patterns. Stageflow validates shape and wiring; it does not ship domain-specific stage types.

## Repository layout

| Path | Purpose |
|------|---------|
| `src/` | CLI, runtime, config loader, MCP, HTTP server |
| `ui/` | Operator console (Vite + React workspace) |
| `tests/` | Vitest suite; **`tests/fixtures/`** is canonical YAML |
| `examples/` | Contributor walkthroughs with READMEs; not shipped to users (only `examples/evals/` samples are packaged) |
| `starters/` | The starter pipelines a new install gets, copied into `$STAGEFLOW_HOME/workspace/starters/` once a provider is connected (`src/project/starters.ts`). Pipelines omit `model`; the copy fills it in. Keep them small, provider-neutral and passing `sf validate --strict` (`tests/project.starters.test.ts`) |
| `docs/` | Public reference (YAML, CLI, CI, MCP, etc.) |
| `skills/` | Harness Agent Skills suite — router, shared MCP-vs-CLI reference, job skills |
| `examples/evals/` | Sample evals: a stage sample (pipeline, dataset, eval, task) and an agent sample (`support-sample.*`: agent, dataset, eval), installed by `POST /api/evals/sample` (`kind` stage or agent) |

### `src/` map (high level)

| Directory | Responsibility |
|-----------|----------------|
| `cli/` | `sf run`, `sf runs`, `sf validate`, `sf eval`, `sf ui`, `sf providers` |
| `catalog/` | Catalog revisions: compile a pipeline and its catalog files into an immutable, content-hashed revision; `RevisionStore` (`revisionStore.ts`) keeps them and every run pins one (`docs/catalog-revisions.md`). It also keeps channels, named pointers to a pipeline or agent revision; `runtime/publishChannel.ts` publishes them for `sf publish`, `/api/channels` and MCP `publish_channel`. Live definitions an embedded Host keeps in a store go through `CatalogDefinitionService` (`definitionService.ts`): a Host write to a pipeline, task, trigger, eval or dataset file runs inside its `write` (`writeCatalogRoot` in `syncCatalogRoots.ts`), or the next sync undoes it |
| `config/` | YAML load/validate, pipeline DAG resolution; pipeline and task loading reads through a `CatalogSource` (`catalogSource.ts`); eval and dataset loaders, write path and sample install |
| `runtime/` | Pipeline runner, stage worker, scheduling; admission is `decideAdmission` (`admission.ts`, pure) plus a `RunQueue` (`runQueue.ts`: leased claims, fair across `(owner, projectRoot)`; `LocalRunQueue` is the in-memory one); small gates (`admissionQueue`, `queuedDone`, `retryStartGate`, `workGate`, `stageDrain`) |
| `hitl/` | Operator gates: controller, answer delivery, timed-out resume, wait support |
| `engine/` | Event-sourced run engine (not the default yet): run event types, the event store interface, `decide()` and the engine loop (linear and DAG pipelines, Clone Chains and feedback loops) |
| `timers/` | Durable timers: store interface, local driver; schedule triggers, GitHub polls and agent schedules run on them |
| `toolExecutor/` | Workspace I/O behind the agent's file and shell tools: interface, local and container executors, Pi operations adapters |
| `runstore/` | SQLite run state under `$STAGEFLOW_HOME` (default `~/.stageflow/`); the `RunStore` port is `port.ts`, with `MemoryRunStore` (`memoryRunStore.ts`) for tests. `src/conformance/runStoreConformance.ts` runs against both. `readRun` and `listRuns` are built by the run projection (`runProjection.ts`, `stageSnapshot.ts`: pure functions over a store's rows), exported from `stageflow/kernel` so other stores use it rather than copy it; both stores call it and the suite checks it |
| `runread/` | Shared run inspection helpers (`waitRun`, `readArtifact`, `waitingGates`, `tailStreamLog`, checkout views); used by MCP, HTTP, CLI, A2A, eval stage runner, debug bundle |
| `agent/` | Pi coding agent adapter. `sessionStep.ts` (`openSessionStep`, `runSessionStep`) is the one place a Host Pi session is opened: model through `ModelAccess`, settings and context wiring, built-in file and shell tools bound to a `ToolExecutor`, usage counted once. Stage attempts, project agent turns, the operator agent, Workshop and Guide all use it; no other file builds a Pi session. A session with no file or shell tools passes `createRefusingToolExecutor` (`toolExecutor/refusing.ts`) |
| `agents/` | Project-owned conversational agents: service (definitions, revisions, sessions), chat turns, tool gate, approvals. Eval sessions (`source: "eval"`, `evalSession.ts`, `evalGate.ts`, `toolRisk.ts`) are agent sessions run for evals |
| `mcp/` | Host MCP server and tools; registration goes through `withToolDefaults` in `defineTool.ts` (annotations from `src/toolkit/meta.ts` `TOOL_META`, listed schemas omit `$schema`, descriptions must not contain `/api/`) |
| `server/` | HTTP routes for the operator console API: `http.ts` dispatches to `*Routes.ts` modules; `routeSupport.ts` has `readJsonBody` (16 MiB cap, `413 payload_too_large`, `400 invalid_json` / `invalid_body` / `invalid_path`) |
| `telemetry/` | Opt-in product telemetry: env snapshot, consent, typed registry, Host emitter and sink, feature counters |
| `browser/` | Browser sessions: profile store, lock, host, login check, teardown (see `docs/browser.md`) |
| `tools/` | Pi tools (`ask_operator`, `emit_stage_envelope`, …) |
| `evals/` | Evals: stats, scoring, compare, plan and snapshot, run manager, graders (envelope and conversation), case runners (`runner/`: stage in `stageCaseRunner.ts`, agent in `agentCaseRunner.ts` with user drivers and the simulator), `EvalEngine` interface with `FakeEngine` and the promptfoo engine (`engine/promptfoo/`), read models for the API (see Evals below). Every eval table read and write goes through `EvalStorePort` (`storePort.ts`): async, owner first; `SqliteEvalStore` (`runstore/sqlite/evalStore.ts`) and `MemoryEvalStore` (`memoryStore.ts`) implement it, `RunStore.evals` exposes it, and `src/conformance/evalStoreConformance.ts` runs against both |
| `envelope/` | Envelope schema and validation |
| `sends/` | What the Host has sent over channels and email, so nothing is sent twice: `SendLedgerStore` (`sendLedgerStore.ts`), `FileSendLedgerStore` and `MemorySendLedgerStore`; `storeSelection.ts` picks the store for sends and for mailbox progress. That is `MailboxStore` (`src/email/mailboxStore.ts`, with `fileMailboxStore.ts` and `memoryMailboxStore.ts`). `src/conformance/sendLedgerStoreConformance.ts` and `mailboxStoreConformance.ts` run against both implementations of each |
| `secrets/` | Secret source interface and the file implementation; Stageflow-owned secret files are read and written only here. Host code reads secrets through the async `SecretSource` on every use and never caches a value. It gets the source from `hostSecretSource()` (`hostSecretSource.ts`: the one given to `createHost({ secrets })`, else the files), never from `createFileSecretSource` |
| `models/` | Model catalog and model access. `modelAccess.ts`: the only way to open a Pi model runtime; takes an owner. `localModelAccess.ts` is the local implementation and the only `ModelRuntime.create` call (`tests/architecture.boundaries.test.ts`, rule `model_runtime`) |
| `blobs/` | File content the Host stores and serves: `BlobStore` interface (`blobStore.ts`), `LocalBlobStore` (keeps each namespace in today's directory; the only place blob I/O lives), `MemoryBlobStore` for tests. Keys are `<namespace>/<path>` (`blobKey.ts`). Artifact content (`artifacts/store.ts`) and A2A artifact content (`a2a/storage.ts`) use it |
| `artifacts/` | Published and indexed artifacts. Every artifact table read and write goes through `ArtifactStorePort` (`storePort.ts`): async, owner first, no handle; multi-step writes (publish, indexing an attempt, storing a refresh) are one atomic method each. `SqliteArtifactStore` (`runstore/sqlite/artifactStore.ts`, with the full-text index in `artifactSearchIndex.ts`) and `MemoryArtifactStore` (`memoryStore.ts`) implement it, and `src/conformance/artifactStoreConformance.ts` runs against both. The rules a store applies to its own rows (live snapshot reconcile in `liveSnapshots.ts`, owner matching in `owners.ts`, search terms in `searchTerms.ts`, `storedProjectMatches`) are pure and exported from `stageflow/kernel`; keep them free of storage imports. The store never reads run or agent tables: run status comes from the caller and eval-session membership from whoever builds the store (the SQLite store's `agent_sessions` subquery is the one exception). A refresh runs functions through the Host's `FunctionInvoker`, given to `createArtifactHostServices({ functions })` |
| `functions/` | Reusable JavaScript functions: service (definitions, revisions, pins), invoker, broker and runner. Every function table read and write goes through `FunctionStorePort` (`storePort.ts`): async, owner first, invocation history included; saving a revision with its definition and pinning a run or session are one atomic method each. `SqliteFunctionStore` (`runstore/sqlite/functionStore.ts`) and `MemoryFunctionStore` (`memoryStore.ts`) implement it, `RunStore.functions` exposes it, and `src/conformance/functionStoreConformance.ts` runs against both. Rows belong to the owner of the request or run (`FunctionService` reads `getRequestOwner()` unless given an owner or an owner source; the agent host acts for the request owner, else the Host owner). The Host builds one `FunctionService` and `FunctionInvoker` from the port and passes them to routes, MCP, agents, stage tools and artifact refresh; no caller builds one from a database handle |
| `a2a/` | A2A server, publications and invocations. Every A2A table read and write goes through `A2aStorePort` (`storePort.ts`): async, owner first; finishing a task with its result and artifact rows is one atomic method. `SqliteA2aStore` (`runstore/sqlite/a2aStore.ts`) and `MemoryA2aStore` (`memoryStore.ts`) implement it, `RunStore.a2a` exposes it, and `src/conformance/a2aStoreConformance.ts` runs against both. `A2aStorage` (`storage.ts`) pairs the port with the Host's `BlobStore` for artifact content (namespace `a2a-artifacts`); rows frozen before blob keys keep a file path, read through `legacyArtifactFile.ts` |
| `identity/` | Consumer identity. Every identity table read and write goes through `IdentityStorePort` (`storePort.ts`): async, owner first. The access rules live once, in `storeOps.ts` (`IdentityReadRules`, `IdentityRules`), over a store's `IdentityTables` (`identityTables.ts`). `IdentityStoreBase` runs each port method inside one `read` or one `transaction`, so a rule never opens one, touches nothing but its rows, and awaits every row call. `SqliteIdentityStore` (`runstore/sqlite/identityStore.ts`) and `MemoryIdentityStore` (`memoryStore.ts`) supply only rows; `createIdentityStore` does the same for a store outside Core. `src/conformance/identityStoreConformance.ts` runs against all of them |
| `owner/` | Owner scope: the one owner type, its resolver (`OwnerResolver`, default `localOwnerResolver`) and request context (`getRequestOwner`). Code below the HTTP/MCP layer takes an owner as an argument: from the request, the run's stored owner, or the Host's `hostOwner`. `LOCAL_OWNER` is named only here, in `src/cli/`, tests and the local adapters in `tests/architecture/localOwner.allowlist.json` (`tests/architecture.localOwner.test.ts`). Every `RunStore` call that touches an owner's rows takes the owner first, so another owner's run reads as "not found" in the store itself; the HTTP guard in `http.ts` and the MCP guard `mcp/runOwnerGuard.ts` (`runHiddenFrom`) check again. Host sweeps that need every owner use the `…AllOwners` store methods |
| `host/` | Public entry `stageflow/host`: `createHost` starts a Host (HTTP API, console, `/mcp`) on injected stores, blobs, model access and owner resolver (`resolveOwner`); anything not given is the local implementation ([docs/embedding-a-host.md](docs/embedding-a-host.md)). The next engine reads its `RunEventStore` from `RunManager`'s `runEvents` option, else the run store's own (`runEventStoreFromStore`) |
| `kernel/` | Public entry `stageflow/kernel`: re-exports the kernel interfaces, their in-memory implementations and helpers. No Host wiring ([docs/kernel-interfaces.md](docs/kernel-interfaces.md)) |
| `conformance/` | Public entry `stageflow/conformance`: one `define*Conformance` Vitest suite per kernel interface. Core's tests run them against its own implementations. Only these files may import `vitest` (`tests/packaging.kernelEntries.test.ts`) |

Entry point: `src/cli.ts`. Library exports: `src/index.ts`, plus `src/kernel/index.ts` (`stageflow/kernel`), `src/conformance/index.ts` (`stageflow/conformance`) and `src/host/index.ts` (`stageflow/host`).

## Commands

From repo root after `npm i`:

```bash
npm run build          # compile CLI to dist/
npm test               # vitest (src + integration); does not pack
npm run test:pack      # pack the package and import it (CI job, not part of npm test)
npm run typecheck      # tsc --noEmit
npm run ui:build       # build console + copy assets into dist/ui
npm run ui:test        # vitest in ui workspace
sf ui                  # operator console (requires build + ui:build)
```

Dev entrypoint without a global install:

```bash
npm run dev -- ui
npm run dev -- run \
  --task tests/fixtures/tasks/sample.task.yaml \
  --pipeline tests/fixtures/pipelines/single.pipeline.yaml
```

Optional: `npm run ui:dev` for Vite hot reload against a running `sf ui` backend.

Repo-root [`stageflow.yaml`](stageflow.yaml) lists example catalog roots and excludes `tests/fixtures` from operator-console browse (fixtures remain loadable by explicit path in tests).

## End-to-end verification

When asked to test Stageflow end to end, or after a breaking change, do not rebuild the procedure by hand. Run `npm run e2e -- --suite full --keep` (needs Docker and an OpenRouter key; see [e2e/README.md](e2e/README.md)), then follow the `AGENT.md` it writes in the run directory. A feature that ships gets a line in `e2e/coverage.yaml`. These scripts call real models, so they are not part of `npm test`.

## YAML authoring

When changing pipeline/stage/task schema, validation, or doc examples:

- Read **[docs/yaml-catalog.md](docs/yaml-catalog.md)** — authoritative schema reference, including `io` / `verify` / `on_verify_fail`, [Clone Chain](docs/yaml-catalog.md#clone-chain), and stage `mcp` / `.mcp.json` ([Stage MCP](docs/yaml-catalog.md#stage-mcp)). Do not author `clonable` / `clone_forks` (rejected).
- **YAML vs IR.** Author new catalog contracts as `io` / `verify` / `on_verify_fail` and map them in `compileTargetContract` (`src/config/yamlDialect.ts`). Runtime types, DAG snapshots, emit, and VSE keep `payload_schema` / `pre_emit_checks` / `completion` / `recovery`. Dual-read of old YAML keys: [`src/config/legacyYaml.ts`](src/config/legacyYaml.ts)
- Treat **`tests/fixtures/`** as canonical YAML; keep `examples/` in sync when behavior changes
- Runnable walkthroughs: **[examples/README.md](examples/README.md)**

Related docs: [evals.md](docs/evals.md), [envelopes.md](docs/envelopes.md), [hitl.md](docs/hitl.md), [cli-reference.md](docs/cli-reference.md), [ci.md](docs/ci.md), [mcp.md](docs/mcp.md).

## Making changes

1. Match existing patterns in the area you touch — minimal, focused diffs
2. Run `npm run typecheck` and only the tests relevant to your change (`npx vitest run tests/<file>.test.ts`, `npm run ui:test` for UI work) before finishing. Do not run the whole suite locally: CI runs it (sharded) on every pull request, so open the PR and rely on CI for the rest
3. No comments unless logic is non-obvious
4. Do not commit secrets or `.env` files

Effect v4 is used at the I/O layer behind Promise-returning entry points. Public CLI, HTTP, MCP, YAML, and `src/index.ts` signatures stay at the Promise boundary.

**New code uses Effect where it fits.** Reach for it when a change owns time (sleeps, deadlines, retries, timeouts: `src/effect/time.ts`), cancellation or scoped resources (`Scope`, `acquireRelease`), per-key or bounded concurrency (`KeyedMutex`, `Semaphore`), typed failures (`defineErrorTag`, `Data.TaggedError`), or I/O behind a service interface (`Context.Service` and `Layer`, `RunStoreService`). Run it at the Promise boundary with `runEffect`; do not leak `Effect` types through the CLI, HTTP, MCP, YAML or `src/index.ts` signatures. Plain `async` code is fine for pure logic and for code that has no time, cancellation, resource or concurrency concern. Do not wrap a call in `Effect.tryPromise` just to adopt Effect: an extra hop changes microtask ordering in races (scheduler completion, `RunChangeBus` delivery, `.unref()` timers), which is why those spots stay as they are. Before converting one, run `tests/engine.dualEngine.test.ts`.

### Work you find along the way

This is for AI agents working on an assigned issue. Contributors can open issues as usual.

- Work on the issue you were given. Don't open new issues, and don't pick the next one: the maintainer decides what gets an issue and in what order.
- When you find a bug, a gap or a follow-up, comment on the issue you're working on: what you found, where in the code, and whether it blocks you. Mention it in the PR too.
- If it blocks you, stop and say so in that comment. If it doesn't, finish the issue as scoped.

### Architecture boundaries

Feature code reaches the database, child processes and the filesystem only through interfaces. `tests/architecture.boundaries.test.ts` enforces this with an allowlist (`tests/architecture/boundaries.allowlist.json`) of the files that still import `better-sqlite3`, `child_process` or `fs` directly.

- Do not add a file to the allowlist to make a feature work. Use or add an interface instead.
- A new adapter (the one place that talks to the database, a process or the disk for an interface) may be added to the allowlist; say why in the PR.
- When your change removes the last such import from a file, remove that file from the allowlist. The test fails until you do.
- A new interface method ships with its conformance test in the same PR. Suites live in `src/conformance/` and are public (`stageflow/conformance`): changing a kernel interface is a breaking change for other implementations, so its changelog line says so ([docs/kernel-interfaces.md](docs/kernel-interfaces.md#stability)).
- Do not write to `process.env` in Host code. Pass the value as an argument or in a child process's `env`. `tests/architecture.processEnv.test.ts` allows only Host-wide constants, stage worker flags and values a library reads only from the environment.
- Do not keep per-user data in module-level variables. Create the state in an object the Host owns and pass it in. `tests/architecture.moduleState.test.ts` lists the module-level state that is allowed and why.

### Reusable JavaScript functions

Read [docs/functions.md](docs/functions.md) before changing function authoring, execution, access or attachments. The field reference is [YAML catalog: Functions](docs/yaml-catalog.md#functions), the REST routes are in [docs/function-api.md](docs/function-api.md), and the MCP tools are in [docs/mcp.md](docs/mcp.md#function-tools). The design spec `docs/specs/reusable-functions.md` is not in the repository; it may exist in a maintainer's local checkout, so ask for it if you need its requirement ids. Where merged code differs from it, the code and the user docs win. Record a contract change in the user docs in the same change.

### Working against a running Host

When asked to create or run a pipeline while a Host (often the Docker console) is already up, follow **[docs/working-against-a-host.md](docs/working-against-a-host.md)**: find the Host and its `home_id` from `GET /livez`, never run a bare `sf run` on the machine against a container Host (`docker exec` or MCP instead), write into `workspace` through the Host unless the user asks for a separate project, run through the Host, and confirm the pipeline, task, run and published artifacts appear in the Host's API before saying done. Never change `project_root` or workspace settings to make something show up.

### CLI / runtime work

- JSON output and exit codes are part of the public contract — see `docs/ci.md` and `tests/cli.*.test.ts`
- Stage worker protocol: `src/runtime/stageWorkerProtocol.ts`
- Provider auth: `src/agent/providerAuth.ts`, `docs/providers.md`

### Browser sessions

Stage `browser:` field, saved logins, shared browser per run. Code: `src/browser/`, `src/cli/browserCommand.ts`, `src/config/stageBrowser.ts`, `builtin-skills/browser/SKILL.md`, plus hooks in `src/runtime/` (scheduler, run manager, stage launcher). Read [docs/browser-internals.md](docs/browser-internals.md) before changing it; user docs are [docs/browser.md](docs/browser.md).

Rules every change must keep:

- The stage browser env is byte-identical for every command, attempt, and resume worker. Compute once, persist, reuse.
- YAML never carries a path or a scope. The Host chooses both.
- The owner scope comes from the run's stored owner, or from the entry point (`LOCAL_OWNER` in the CLI, the request owner in routes). Remaining hosted gaps are marked `TRACKED(#n)` in the code (`grep -rn "TRACKED(#" src`) and listed in the table in [docs/browser-internals.md](docs/browser-internals.md#multi-tenant-todo). Keep new code taking a scope as input, never a literal.
- Tests use an injected `BrowserRunner` (no real `agent-browser`) and a per-test `socketRoot`. `tests/globalSetup.socketLeakGuard.ts` fails the run on leaked socket dirs.

Real Chrome smoke test (opt-in, needs `agent-browser` on `PATH`): `STAGEFLOW_BROWSER_SMOKE=1 npx vitest run tests/browser.realChrome.smoke.test.ts`

### Context and compaction

Pi stage sessions, project agents and the operator agent compact their own context. Code: `src/compaction/`, `src/tools/workingState.ts`, `src/agent/piSettings.ts`, `src/agent/toolOutputBudget*.ts`, `src/agent/compactionEvents.ts`. User docs: **[docs/context-and-compaction.md](docs/context-and-compaction.md)**. Read that page before changing any of it.

Rules every change must keep:

- **Compaction is always on and not configurable.** Build Pi settings only through `createPiSettingsManager()`; never write `compaction: { enabled: false }`.
- **Compaction is ordinary work.** Its model call is charged to the stage's `StageUsage` and the agent's cost like any other call; add no special budget handling.
- **The assignment lives in the system prompt** (`composeStagePiSystemPrompt`), which compaction never rewrites. Do not move the envelope contract back into the first user message.
- **`read` and `bash` share a per-turn token cap** (`decideTurnCap`); the first result of a turn always returns.
- **Pinned facts, directives, cleared-result placeholders and working state are deterministic and secret-scrubbed** (`redactString` plus `scrubSecrets`). A secret never enters `stageflowPinned` details, the summary sections or `working_state`.
- **Only re-fetchable, successful read-only tool results may be cleared** (`classifyForClearing` fails closed). Errors, operator answers, emits and side-effecting calls are never cleared.
- **The hook falls back to Pi's default compaction on any failure**, never to nothing; an abort is rethrown.
- **`working_state` is internal**: it bypasses the agent tool gate and approvals (eval sessions included: it only touches the session's own state), is exempt from the tool-output budget, and its guidance (`WORKING_STATE_GUIDANCE`) is in every stage, agent and operator system prompt. `createSessionContextWiring` (`src/compaction/sessionWiring.ts`) owns all of that for stages, project agents and the operator agent; do not hand-list these extensions, tool names or exemptions in an adapter.
- **One scrubber for compaction text** (`src/compaction/scrub.ts`): pinned facts, directives, summarizer input and output, the rendered sections and `working_state` values all go through `scrubSecrets`. It can over-redact (`token_count=5`), so `working_state` tells the model when it redacted a value.
- **Bump `COMPACTION_PROMPT_VERSION`** (`src/compaction/types.ts`) when the focus prompt or the summary section layout changes. The compaction evaluation harness is maintainer-only (kept outside this repository); owners re-run it before and after a prompt bump — agents do not run it.
- **OpenRouter routing is a Host concern.** `createOpenRouterRoutingExtension` only adds `require_parameters` to tool requests and never overrides routing set in `models.json`; do not put a provider in YAML.
- **A leaked tool call ends the stage with a clear provider error** (`LEAKED_TOOL_CALL_ERROR`), not `missing emit_stage_envelope`.
- **No test calls a real model.** The harness's real-model runs are manual and capped (`--max-cost-usd`).

### Generative UI

Cards in chat (`present_ui`), showing a saved artifact, `save_card` and `publish_artifact` for stages, project agents, public chat visitors and the Guide. Code: `src/genui/` (kinds, validation, surfaces, budget, prompts, tool specs, adapters), `src/artifacts/owners.ts` (owner registry), the callers `src/tools/publishArtifact.ts`, `src/agents/runtime/piRuntime.ts`, `src/guide/presentUi.ts`, `src/guide/saveCard.ts`, and the console `ui/src/chat/parts/` (`formatRegistry.tsx`, `formats.tsx`, `cardPart.tsx`, `htmlCardFrame.tsx`) and `ui/src/redesign/artifacts/sandbox/`. Contributor docs: **[docs/generative-ui-internals.md](docs/generative-ui-internals.md)**; user docs: [docs/artifacts.md](docs/artifacts.md). Read the internals page before changing any of it.

Rules every change must keep:

- **`src/genui/` owns the behaviour.** It imports nothing from `src/agents/`, `src/guide/`, `src/operatorAgent/`, `src/tools/` or `src/mcp/` (it may use `src/artifacts/` and `src/config/` types). `src/guide/` never imports `src/agents/` generative UI code.
- **Card and publish validation go through the kind registry** (`src/genui/kinds.ts`, `validate.ts`). One validator per kind; card-only rules are `mode: "card"`. Limits live on the kind entry. Error codes are public.
- **Each tool is defined once** (`presentUiSpec`, `saveCardSpec`, `publishArtifactSpec` in `tools.ts`). Adapters (`adapters/pi.ts`, `adapters/operator.ts`) map results and contain no business logic.
- **A new caller builds a `Surface`; it does not copy present, save or publish logic.** Differences between callers are `SurfacePolicy` values, `Surface` fields (`owner`, `hidden`) or port implementations; `src/genui` never branches on owner kind. The HTML-cards signal goes only into the policy. The `ui.persistence` default is decided only by `uiKeepsCardsInConversation`.
- **One budget.** `TurnBudget` reserves a slot before any await and releases it on failure; rate-limit keys come only from `surfaceKey`.
- **One prompt composer.** Generative UI prompt text comes from `src/genui/prompt.ts`. Caller-only rules stay in the caller's playbook.
- **`save_card` is one operation** (`save.ts`) over a `CardSource` port. A visitor's saved card stays in that visitor's conversation (session scope).
- **Owner-kind behaviour comes from `src/artifacts/owners.ts`.** Do not add `owner_kind` switches elsewhere; adding an owner kind is one descriptor plus the union member. No schema change.
- **Console: one sandbox frame core** (`useSandboxBridge`, height guard on every frame), **one sandbox-origin hook** (`useSandboxOrigin`, providers `ChatSandboxProvider` and `ConsoleSandboxProvider`), **one format registry** (`registerFormatRenderer`) for the card body and the artifact view. Heavy renderers stay behind `lazy` imports and `npm run ui:budget` must pass.
- **The conformance suite must pass** (`tests/genui.conformance.test.ts`), and a new surface or card kind is added to it.

### Tests

- Tests live in `tests/*.test.ts`
- Fixtures: `tests/fixtures/pipelines/`, `stages/`, `tasks/`
- Prefer extending fixtures over inline YAML when behavior is catalog-driven

## UI work

Operator console code lives in **`ui/`**. Read **[ui/AGENTS.md](ui/AGENTS.md)** for UI-specific rules (redesign design system and tokens, how much Astryx is left, legacy chrome exception, UX docs, component map). Do not duplicate that file here.

### Connections (communication channels and tools)

Send-only stage channels are built (`src/channels/`, `src/tools/sendMessage.ts`, `src/server/channelRoutes.ts`, `ui/src/redesign/connections/`, the editor's `StageChannelsSection`). User docs: **[docs/channels.md](docs/channels.md)**. Before changing them or adding a provider, read that page.

Rules every change must keep:

- A secret is never a YAML value, never in a response, log, error, run state or the stage worker. Providers get secrets only through `ResolvedConnection` (non-enumerable). Errors carry codes, never response bodies or request URLs.
- Recipients are pinned in YAML. The agent never chooses one.
- A send that may have reached the provider is `CHANNEL_SEND_OUTCOME_UNKNOWN` and is never resent. Only definite failures (refused connection, DNS/TLS, 4xx) are retryable or resendable under a new key.
- A stage uses one channel (`MAX_CHANNELS_PER_STAGE`). Keep it enforced at parse, merge, validation and send; tests that need several raise it with `setStageChannelLimitForTests`.
- Connections are host-level (`$STAGEFLOW_HOME/connections.yaml`, project file wins, `STAGEFLOW_CONNECTIONS_FILE` overrides). The test setup pins an empty `STAGEFLOW_HOME` so host files never leak in.
- A provider is one file: its adapter, its `meta` (form fields, recipient shape, examples; the console renders from `GET /api/connections/meta`) and its tests. Every `ChannelErrorCode` is explained once in `src/channels/errorInfo.ts` (a `Record`, so a missing entry is a compile error). After changing either, run `npx tsx scripts/generate-channel-meta-fixture.ts` so the console fixture matches; `tests/channels.metaFixture.test.ts` fails if it does not.
- Connection edits (create, replace key, enable, remove) go through `ConnectionEdits.apply`, which changes secrets and file together and undoes both on failure. Do not write the secret store or `connections.yaml` anywhere else.
- Connections, A2A configuration, console MCP servers and email accounts are read and written through `HostConfigStore` (`src/config/hostConfigStore.ts`, `hostConfigStore()` in `hostConfigSelection.ts`; `fileHostConfigStore.ts` is the files). `put` takes the text last read. Open a `ChannelHost` or `EmailAccounts` (`open()`) before reading it.
- Provider tests use the local HTTP fixture or a fake SDK importer, never the network. Real-account smoke tests are opt-in env-gated files.

### Evals

Evals check a stage or an agent over a dataset of cases, grade every output (for an agent, the whole conversation and its tool calls), repeat each case and compare runs. Code: `src/evals/`, loaders and write path in `src/config/` (`loadEval.ts`, `validateEval.ts`, `loadDataset.ts`, `writeEval.ts`, `writeDataset.ts`, `installEvalSample.ts`), `src/cli/evalCommand.ts`, `src/server/evalRoutes.ts`, `src/mcp/evalTools.ts`, console `ui/src/redesign/evals/`. User docs: **[docs/evals.md](docs/evals.md)** and [docs/console-evals.md](docs/console-evals.md). Where merged code differs from an unpublished note, the code and the user docs win.

Rules every change must keep:

- **Numbers are computed in three files only:** `src/evals/stats.ts`, `scoring.ts` and `compare.ts`. The UI formats what the API returns and never computes a statistic. A change to a formula needs a hand-computed test.
- **Nothing outside `src/evals/engine/promptfoo/` imports or names promptfoo types.** The engine sits behind the `EvalEngine` interface; `FakeEngine` is what tests use. Engine status, install, pinned-version and run-token modules in that folder are wiring that the CLI, doctor and server may import; shared helpers (`src/evals/judgeProviders.ts`, `providerKeys.ts`) live outside it.
- **The engine never touches the store.** It reports results through callbacks; `EvalRunManager` persists them, owns the cost limit, cancel and one-run-at-a-time.
- **Graders read a normalized subject** (`src/evals/graders/subject.ts`), never the stage envelope or an agent session directly. There are two kinds of subject, `envelope` (stage) and `conversation` (agent, built by `runner/conversationSubject.ts`); a grader that cannot apply to a kind is `EVAL_GRADER_NOT_APPLICABLE` at validation.
- **The target is a tagged reference** (`kind`). Result tables are target-neutral: no stage-only columns; stage details live in JSON columns and the config snapshot.
- **A config snapshot is written once and never edited.** The fingerprint covers what changes results and excludes the cost cap and concurrency.
- **Bump `RUBRIC_PROMPT_VERSION`** (`src/evals/constants.ts`) whenever the stage judge prompt text changes; it is part of the snapshot and the fingerprint. Bump `CONVERSATION_RUBRIC_PROMPT_VERSION` for the conversation judge prompt and `SIMULATOR_PROMPT_VERSION` for the simulator prompt, not the stage constant, so stage fingerprints stay comparable.
- **Agent evals: eval sessions are hidden.** A session an eval opens is an agent session with `source: "eval"`. Every operator-facing list, count, Inbox, approval and retention path in `src/agents/` excludes them; pass `includeEval` only in eval code, and never expose it to a request parameter. A new agent query must keep the exclusion.
- **Agent evals: the eval tool gate fails closed and cannot weaken the real gate.** `src/agents/evalGate.ts` runs first for eval sessions only; a session with no registered gate is denied every tool; a non-eval session's gate path stays byte-identical. Tool classification lives in `toolRisk.ts`; anything not provably read-only (MCP tools included) is stubbed unless the author lists it.
- **Agent evals: `read_only` is the default tool policy and `real` needs explicit consent twice** (`conversation.allow_real_tools` in the file and the per-run flag). Run-time overrides may only make a policy safer. `run_eval`, `agent_chat`, `fire_trigger` and (outside `real`) `probe_project_mcp` and sub-agent calls are always blocked in eval sessions. No approval row is ever created for an eval session.
- **Agent evals: transcripts are stored redacted** (`redactSecrets` before capping); the conversation subject is the only thing graders, the judge and the console read. Agent case code stays in `src/evals/runner/agentCaseRunner.ts` and never touches the stage runner; the dispatcher `caseRunner.ts` picks by target kind.
- **The agent sample must stay judge-free.** `examples/evals/support-sample.*` runs in `script` mode with no `rubric` or `goal_reached` grader and read-only tools; `tests/examples.agentEvals.test.ts` checks it. `installEvalSample` writes its agent through the agent service, never as a hand-written file.
- **The run token** that authorizes the engine's callback to the Host is never logged, put in an error, a config file or a response.
- **No secret in generated engine config or results.** The judge key goes through the child process environment only. A grader error stores a code, never the provider's response body.
- **Third-party eval telemetry stays off.** The promptfoo engine child gets the `PROMPTFOO_DISABLE_*` flags and the network guard that blocks `*.promptfoo.app` / `*.promptfoo.dev`; do not remove either. This rule is separate from Stageflow's own opt-in product telemetry ([docs/telemetry.md](docs/telemetry.md)).
- **No test calls a real model or the network.** Tests use `FakeEngine`, fake runners and the local HTTP fixtures. The real-engine smoke test is opt-in (`STAGEFLOW_EVALS_SMOKE=1 npx vitest run tests/evals.promptfoo.smoke.test.ts`).
- **All eval and dataset writes go through the write path** (`src/config/writeEval.ts`, `writeDataset.ts`, atomic with a base hash and `FILE_CHANGED`). Do not write those files anywhere else.
- **Failure sorting is manual, suggestion-only and its own code.** `src/evals/triage/` (classifiers behind `FailureClassifier`: `jev` over injectable `fetch`, `judge` over the simulator's one-shot model call) never touches the promptfoo engine, never runs after a run on its own, and never tags: only an accept writes tags, through `putEvalReview`. The numbers (`summary`) are computed in `src/evals/read/suggestions.ts`, not the UI. Bump `TRIAGE_PROMPT_VERSION` (not the rubric or simulator constants) when the questions, bucket criteria or judge prompt in `triage/prompts.ts` change. The Jev model id is pinned (`JEV_MODEL_ID`, never `jev-latest`) and recorded on every suggestion; Jev spend is `triage_cost_usd`, outside the run's cost cap. The TypeSafe key comes from `credentials.ts` only (stored `typesafe` credential, then `STAGEFLOW_PROVIDER_TYPESAFE_API_KEY`, `TYPESAFE_API_KEY`, `JEV_API_KEY`) and is never logged, returned, stored or put in an error; status reports source names only. The classifier state is the bounded, redacted `stateBuilder.ts` text (24k chars). Tests use the local System One fixture (`tests/helpers/systemOneFixture.ts`); the real endpoint is opt-in (`STAGEFLOW_JEV_SMOKE=1 npx vitest run tests/evals.jev.smoke.test.ts`). Suggestions are deleted with their run (cascade); keep `docs/evals.md` ("Sort failures automatically" and its privacy lines) in sync.
- **Judge-capable providers** are the rows of `JUDGE_PROVIDERS` (`anthropic`, `openai`, `openrouter`). Add one only after verifying its mapping against the engine.
- **Finding codes are public.** Keep `docs/yaml-catalog.md` (eval and dataset tables) in sync when you add or rename one. Update `docs/evals.md` when behavior changes, and keep `examples/evals/` and `tests/fixtures/evals/` in sync. The agent chapter is "Evals for agents" in `docs/evals.md`; its privacy statement must keep saying that a simulator model and the judge read the conversation, that `real` tools act on the project, and that eval sessions are hidden.

### Product telemetry

Anonymous usage counts from the Host only. Code: `src/telemetry/` (`consent.ts`, `envSnapshot.ts`, `installEnvSnapshot.ts`, `registry.ts`, `emitter.ts`, `sink.ts`, `posthogSink.ts`, `featureUsage.ts`, `productEvents.ts`, `client.ts`, `hostFacts.ts`), the relay Worker `infra/telemetry-relay/` (deployed at `telemetry.stage-flow.dev`), `src/server/telemetryRoutes.ts`, `src/cli/telemetryCommand.ts`, console `ui/src/redesign/telemetry/` and `ui/src/redesign/settings/SettingsPrivacyTelemetryPanel.tsx`. User docs: **[docs/telemetry.md](docs/telemetry.md)**. Read that page before changing consent, the registry, emission, or the sink.

Rules every change must keep:

- **Opt-in and off by default.** Default consent is disabled; never enable telemetry without an explicit operator choice or `STAGEFLOW_TELEMETRY=1` forced on.
- **Closed typed registry.** Every event and property lives in `TELEMETRY_REGISTRY` (`src/telemetry/registry.ts`). A new event needs a registry entry, a line in `docs/telemetry.md`, and the docs consistency test passing; free-form strings are not allowed.
- **Prompt version bumps for new categories only.** Adding a new event name bumps `TELEMETRY_PROMPT_VERSION` in `ui/src/redesign/telemetry/telemetryApi.ts` so undecided installs are re-prompted; adding a field to an existing event does not bump it.
- **Host-only emission.** Production call sites use `getHostTelemetry()` on the Host. The CLI and browser send nothing; they read and write consent through the Host API or the consent file (`sf telemetry` is host-down file access only).
- **No content.** Never send prompts, YAML, paths, names, model ids, artifact bodies, or secrets; only registry-approved enums, numbers, and booleans.
- **Drop on failure.** In-memory queue, single attempt, 3s send timeout, no disk buffer, no retry. Telemetry errors must not change runs, exit codes, or operator-visible errors.
- **Consent at enqueue and flush.** `createTelemetryEmitter` checks `consentState` before queueing and again before each batch send; turning off clears the queue immediately, and a queued event whose consent decision no longer matches is dropped.
- **Env snapshot for locks.** Consent reads `readTelemetryEnvSnapshot()` only — values captured in `installEnvSnapshot.ts` before startup overwrites `DO_NOT_TRACK`, never live `process.env` for lock keys.
- **No PostHog key in the package.** Hosts send to the relay without a key; the relay holds the project key as a Worker secret and forwards only events that pass the registry. Its allowlist (`infra/telemetry-relay/src/allowlist.json`) is generated from the registry: after changing the registry run `npx tsx scripts/generate-telemetry-relay-allowlist.ts` and redeploy the relay before releasing, or new events are dropped (a new property on an existing event is stripped, not dropped). `tests/telemetry.relay.test.ts` fails when the two differ.
- **Emit through the existing helpers.** Feature adoption goes through `noteFeatureUsed(feature)` (`featureUsage.ts`, once per Host process); run and provider events go through `productEvents.ts`. Feature, channel, browser, function and artifact code must not call `emit` directly or pass names or content.
- **The run store stays telemetry-free.** `src/runstore/` never imports `src/telemetry/`. `SqliteRunStore` calls an optional `onRunTerminal` hook the first time a run finishes; Host bootstrap wires it to `noteRunTerminal`, and the CLI's local store is never wired, so `sf run` stays silent. Who started a run is the existing `runs.origin` column (`ui`, `cli`, `mcp`, `eval`); only `ui`, `cli` and `mcp` are reported, and run meta still exposes only `eval`.
- **A Host the CLI spawns gets the operator's real env.** Build its env with `childEnvWithOriginalTelemetryEnv` (`envSnapshot.ts`) so its snapshot sees the original `DO_NOT_TRACK`, not the `1` that `telemetryEnv.ts` sets. Stage workers, promptfoo and other third-party children keep `DO_NOT_TRACK=1`.
- **Shutdown flushes after stage drain**, bounded by `TELEMETRY_SHUTDOWN_TIMEOUT_MS`, then uninstalls the emitter. It never delays shutdown past that bound or changes an exit code.
- **The console prompt honors any decision.** A choice made in Settings or with `sf telemetry` counts as an answer (`decidedAt` set); only prompt answers are re-asked after a `TELEMETRY_PROMPT_VERSION` bump. Settings writes send `promptedVersion`.
- **Relay operations.** Deploy with `npx wrangler deploy` from `infra/telemetry-relay/` (a Cloudflare account that owns `stage-flow.dev`; a `telemetry.stage-flow.dev/*` route sits ahead of the zone's `*.stage-flow.dev/*` edge route). The PostHog project key is the Worker secret `POSTHOG_PROJECT_KEY`, set with `wrangler secret put`; never put it in a file, commit, log or prompt. See `infra/telemetry-relay/README.md`.
- **Public statements stay true.** `docs/telemetry.md` (its "At a glance" table and "What is never sent"), `SECURITY.md`, the README "Privacy and telemetry" section and `docs/console-settings.md` describe this behaviour to operators. Update them in the same change when what is sent, where it goes, or how to turn it off changes.
- **No MCP tool for consent.** Operators use the console or `sf telemetry`; do not register an MCP consent tool.
- **Hermetic tests.** `tests/setup/telemetryNetworkGuard.ts` blocks the real relay and PostHog hosts; tests inject `createFakeTelemetrySink()` (`src/telemetry/fakeSink.ts`) or local HTTP fixtures. No test reaches the public telemetry network.

## Compound Engineering contributor skills

The project's coding agents can use the 37 [Compound Engineering](https://github.com/EveryInc/compound-engineering-plugin) skills, pinned to revision `4ba48871919650d43a412e3faf0374272fdc209d`.

- Install or restore them in a checkout with `python3 scripts/install-compound-skills.py` (Python 3.9+ and network access required). The installer preserves conflicting existing skills rather than overwriting them.
- Canonical installed skills live in `.agents/skills/<name>/SKILL.md`; `.claude/skills/`, `.cursor/skills/` and `.pi/skills/` contain per-skill links for their hosts. Installation output is local and gitignored; run the installer in each new checkout.
- Use `$ce-plan`, `$ce-work`, `$ce-code-review`, or `$ce-help` in Codex; slash-skill hosts use `/ce-plan`, `/ce-work`, etc. A host without automatic discovery can read the relevant `SKILL.md` and its referenced files directly. Reload skills or start a fresh agent session if they are not visible.
- These are contributor workflow skills. They do not change Stageflow's packaged skills suite or automatically bind a skill to a pipeline stage. Tool-dependent workflows require the tools supported by the current host.
- Follow this repository's instructions and the user's authorization when applying a skill. Installing the skills does not run their workflows.

## Documentation

- Public docs index: [docs/README.md](docs/README.md)
- Human contributor flow: [CONTRIBUTING.md](CONTRIBUTING.md)

## Positioning (public copy)

When writing user-facing text, avoid framing Stageflow as an SDLC-only tool. Lead with **configurable stages / pipelines**; cite SDLC as one example among others (releases, research, ops, etc.).
