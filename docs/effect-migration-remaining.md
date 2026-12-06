---
layout: default
title: Effect migration, remaining spikes
---

# Effect migration, remaining spikes

Waves 0–28 are written and implemented: wave 24 (X1–X9), wave 25 (Y1–Y7), wave 26 (Z1–Z9), wave 27 (H1–H10) and wave 28 (C1–C8) have the parked spots listed below. A new I/O module needs a wave 29 document before it is migrated. After the route split, `src/server/http.ts` is dispatch only; the route families named in waves 12 and 23 now live in `src/server/*Routes.ts`.

Parked items (each has its reason in the wave table): X3, X4 (partial), X6, X7 and X9 timers; Z9 file-private `Effect<_, Error>` helpers; Y4, Y5 and Y6 fake-timer tests; H3, H4, H6, H8 and H10 Host runtime reach; C2, C3, C5 and C8 concurrency state.

The rules stay [Effect migration (contributors)](effect-migration.md).

## Done (implemented)

| Spike | Packages | Document |
| --- | --- | --- |
| First | E0–E17 | [effect-migration-spike.md](effect-migration-spike.md) |
| Wave 7 | F1–F5. F6 did not start | [effect-migration-spike-wave7.md](effect-migration-spike-wave7.md) |
| Wave 8 | G1–G4 | [effect-migration-spike-wave8.md](effect-migration-spike-wave8.md) |
| Wave 9 | H1–H4 | [effect-migration-spike-wave9.md](effect-migration-spike-wave9.md) |
| Wave 10 | I1–I6 | [effect-migration-spike-wave10.md](effect-migration-spike-wave10.md) |

`updateRunStatus` production calls are on `RunStoreService`. `RunStore` still has many methods that are not.

## Waves 11–23 (implemented)

| Order | Spike | What it covers | Document |
| --- | --- | --- | --- |
| 1 | Wave 11 | Route modules under `src/server/` that do not import Effect | [wave 11](effect-migration-spike-wave11.md) |
| 2 | Wave 12 | Route families still inline in `src/server/http.ts` (L1–L6) | [wave 12](effect-migration-spike-wave12.md) |
| 3 | Wave 13 | Run reads and the rest of `src/runread/` | [wave 13](effect-migration-spike-wave13.md) |
| 4 | Wave 14 | Stage-execution, cancel, delete, and `close` on the store | [wave 14](effect-migration-spike-wave14.md) |
| 5 | Wave 15 | Eval, trigger, and project rows on the store | [wave 15](effect-migration-spike-wave15.md) |
| 6 | Wave 16 | MCP tool handlers | [wave 16](effect-migration-spike-wave16.md) |
| 7 | Wave 17 | CLI commands | [wave 17](effect-migration-spike-wave17.md) |
| 8 | Wave 18 | Project agents and the operator agent | [wave 18](effect-migration-spike-wave18.md) |
| 9 | Wave 19 | Eval runner, outside the numbers and the promptfoo child | [wave 19](effect-migration-spike-wave19.md) |
| 10 | Wave 20 | Catalog loaders that still return `LoadOutcome` directly | [wave 20](effect-migration-spike-wave20.md) |
| 11 | Wave 21 | Channel providers and the channel host | [wave 21](effect-migration-spike-wave21.md) |
| 12 | Wave 22 | Named remaining source directories (git, browser hosts, functions, identity, guide, workshop, artifacts, archive, update, diagnostics, preflight, projection, net, compaction wiring, genui, tools) | [wave 22](effect-migration-spike-wave22.md) |
| 13 | Wave 23 | Leftovers earlier spikes deferred: remaining `http.ts` families, host bootstrap, a2a, memory, email, project, catalog, config writes, agent auth/MCP isolation, hosted runtime, hitl, toolkit, leftover runtime adapters | [wave 23](effect-migration-spike-wave23.md) |

## Wave 24 (implemented, with parked spots)

Document: [wave 24](effect-migration-spike-wave24.md). Shared helpers are in `src/effect/time.ts` (`sleepWithSignal`, `withDeadline`, `unrefSleep`, `abortedError`), tested in `tests/effect.time.test.ts`.

| Package | Status | Done | Parked, with reason |
| --- | --- | --- | --- |
| X1 | done | `src/effect/time.ts` and its test | The test layer is `TestClock.layer()` used directly in the test; no testing import is shipped from `src/` |
| X2 | done | `sleepAbortable` (now `sleepWithSignal`), `hostClient.ts`, `runCommand.ts`, `updateCommand.ts`, `update/apply.ts` sleeps, `evalCommand.ts` poll race (`Effect.raceFirst` of sleep and the wake promise) | None. The `waitRun` loop, its constants and clamps are unchanged |
| X3 | parked | None | All four sources are `setInterval(...).unref()` with a single-flight skip, started from sync paths, and their tick bodies already run through Effect. A fiber would not be `unref`'d and `Schedule.fixed` overruns differently from the skip, so the timers stay |
| X4 | partial | `channelChecks.ts` (attempt deadline through `withDeadline`, `Effect.sleep` between attempts), `health.ts` `runCheck` deadline, `withSendTimeout` (`Effect.raceFirst`, `CHANNEL_SEND_OUTCOME_UNKNOWN`, never retried) | `channelChecks.ts` keeps its loop over `retryDelaysMs` because each retry has its own wait and no `Schedule` in 4.2.0 takes a delay list. `health.ts` keeps its per-connection `setTimeout(...).unref()` schedule and backoff formula (keyed timers cleared from `stop`). `channels/service.ts` keeps `AbortSignal.timeout(10000)`, which is passed to the provider check |
| X5 | done | `sendBatch` deadline (`Effect.raceFirst` with `unrefSleep`, one attempt, 3 s, drop on failure), shared `boundedSleep` replaced by `unrefSleep` | Flush and heartbeat intervals stay, as listed in "Not converted" in the wave document |
| X6 | partial | `awaitFinished`, `stageCaseRunner` `sleep`, `FakeAgentBackend` `waitOrAbort`, `FakeEngine` `sleep`, `jevClassifier` `defaultSleep` | Wall, turn and stuck-grace timers in `stageCaseRunner.awaitRun`, `agentCaseRunner.ts` and `internalAgentCaseRunner.ts`: their callbacks have side effects and decide fingerprinted `timeout` verdicts, so order and tie-breaking stay |
| X7 | partial | `RunManager.waitForPromise` (same message), the two 25 ms drain spins, `ensureGlobalService.ts` `sleep` | `hosted/runtime.ts` `sleep` (the `stop()` close-versus-grace race needs a plain timer: with `Effect.sleep` the "returns timed_out when the run exceeds timeoutMs" test saw no stage close), `hosted/runtime.ts` 15 ms `stopped` poll and its races, `shutdown.ts` `waitUntil` (escalation waiters resolve it from outside), and the 1500 ms probe aborts in `ensureGlobalService.ts` and `hostLock.ts` (they abort a `fetch`) |
| X8 | done | `git/cache.ts`, `stageProfileLock.ts`, `anchor.ts`, `browserTeardown.ts` (poll and `beforeTeardown` bound), `loginCheck.ts` settle, `containerBrowserHost.ts` local `sleep` removed | None |
| X9 | partial | `email/adapter.ts` `receiveWork` and `bounded` (one `raceDeadline`: work, cancel and `EMAIL_TIMEOUT`, `close()` runs on expiry) | `email/events.ts` reconnect backoff (unref'd timer on a watcher that other paths cancel; formula unchanged), `email/triggers.ts` and `runtime/emailSource.ts` timers (connection lifecycle) |

Known test notes: `tests/browser.providerNeutral.test.ts` ("imports no SDK or network client into the browser ports and hosts") already failed before wave 24 because four `src/browser/` files imported `effect`; wave 24 adds four more files to its list. `tests/server.shutdown.test.ts` "SIGTERM-ignoring worker forces exit 5" fails on the unmodified tree too.

## Wave 26 (implemented, with parked spots)

Document: [wave 26](effect-migration-spike-wave26.md). Typed errors. Shared helpers are in `src/effect/errorTag.ts` (`defineErrorTag`, `UntypedFailure`, `toUntypedFailure`, `isTagged`). Tests: `tests/effect.bridge.test.ts` and `tests/effect.errorTags.test.ts` (one case per tagged class: `_tag` present and not enumerable, `instanceof`, `name`, `message` and fields unchanged, `runEffect(Effect.fail(error))` rejects with the same instance). `runEffect.ts` is unchanged.

| Package | Status | Done | Parked, with reason |
| --- | --- | --- | --- |
| Z1 | done | `errorTag.ts`; `toUntypedFailure` replaces the inline `cause instanceof Error ? cause : new Error(String(cause))` in the `*Effect.ts` modules (project, operator, workshop, a2a, email, git, function, identity, stage port); bridge tests | The same expression in the other ~90 files stays: the package names the `*Effect.ts` modules only |
| Z2 | done | `StoreOpenError` and `StoreSchemaError` tagged; `RunStoreService` channel is `RunStoreFailure` (`StoreOpenError \| StoreSchemaError \| UntypedFailure`) | None |
| Z3 | done | `CatalogSourceError` and `SecretSourceError` tagged | None |
| Z4 | done | `ModelAccessError` and `ProviderAuthError` tagged; `ModelAccessService` channel is `ModelAccessFailure`, `StagePortService` channel is `StagePortFailure` (`ModelAccessError \| ProviderAuthError \| UntypedFailure`) | `StageSessionReconstructError` and `AskOperatorError` stay untagged (Pi and Claude session mechanics) |
| Z5 | done | Browser runner, trigger source and telemetry sink channels are `UntypedFailure` (fixed fallback messages kept); engine channel is `EngineError \| UntypedFailure`; the promptfoo `EngineError` carries the tag `PromptfooEngineError` | The other two `EngineError` classes are not tagged (no port channel names them) |
| Z6 | done | `A2aApplicationError`, `A2aManagementError`, `EmailError`, `GitError`, `FunctionError`, `ConsumerAccessError`, `WorkshopSessionStoreError`, `WorkshopBuildStoreError` tagged; the eight `*Await` modules have named failure unions | None |
| Z7 | done | `HostedRuntimeError`, `PipelinePreflightError`, `InlinePipelineTooLargeError`, `QueuedRunActivationAborted`, `HostNotAcceptingError`, `DuplicateRetryRootError`, `RetryCoordinatorInactiveError`, `RetryRootWaitTimeoutError`, `RunRevisionMissingError`, `EnvelopeRefError`, `SecretUnavailableError`, `CredentialMaterialisationError`, `PipelineValidationError` tagged | `HostedRuntimeError` is exported from `src/index.ts`; it gains a type-only readonly `_tag` member |
| Z8 | done | `ChannelError`, `AgentError`, `HostConfigError`, `CatalogPathError`, `EvalsWriteError`, `FileChangedError`, `StageMcpError`, `ArtifactPublishError`, `ArtifactQueryError`, `ArtifactContentError` tagged | None |
| Z9 | partial | `EvalRunError`, `EvalStoreError`, `ClassifierError`, `SimulatorError`, `DriverScenarioError`, `EvalApiError`, `SandboxError`, `PlatformBrowserError`, `ProfileCatalogError`, `LoginFlowError`, `SessionApiError`, `InvalidProfileKeyError`, `LiveViewRelayError`, `BlockedSiteError`, `MemoryError`, `RunEventStoreError`, `ArchiveError`, `BackupError`, `RestoreError`, `RunSubmissionExistsError`, `BashPreflightError`, `ClaudeRootError`, `HostLockError`, `BindRefusedError`, `GuideError`, `CardsUnavailableError` tagged | `CompareMismatchError` (`src/evals/compare.ts` is a numbers file, not a spike), `GuideCardError` (`guide/cardContract.ts` is typechecked by the console), `TelemetryValidationError` and `TelemetryConsentError` (do-not-convert), `src/engine/errors.ts` `EngineError` (no port channel names it), and the file-private errors in the do-not-convert list |

A tag is a non-enumerable prototype property, so `Object.keys`, `JSON.stringify` and `toEqual` see no new key. An `Error` a library throws is passed through as the same instance and typed `UntypedFailure`; at run time it has no `_tag`, so `Effect.catchTag("UntypedFailure", ...)` does not match it. A non-`Error` rejection becomes a real `UntypedFailure` (`name` is `"Error"`, same message as before).

Still `Effect.Effect<_, Error>` after Z9: file-private `*Io` and `attempt` helpers (`channelChecks.ts`, `pipelinePreflight.ts`, `artifactStoreCheck.ts`, `piIsolatedMcp.ts`, `piIsolatedMcpProbe.ts`, `providerAuth.ts`, `containerBrowserHost.ts`, `writeEval.ts`, `writeDataset.ts`, `evalRoutes.ts`, `hosted/runtime.ts`, `stageWorker.ts`, `sandboxDesk.ts`, `sandboxContainer.ts`, `sandboxFiles.ts`, `stageMcpHost.ts`, `qaTrail.ts`). None is a port channel; they need a later document before they are typed.

Known test notes: `tests/hosted.runtime.test.ts` "returns timed_out when the run exceeds timeoutMs" fails on the current tree with and without the wave 26 changes.

## Wave 27 (implemented, with parked spots)

Document: [wave 27](effect-migration-spike-wave27.md). Host runtime and scoped lifetimes. `runEffectOn(runtime, effect, options?)` is in `src/effect/runEffect.ts` beside the unchanged `runEffect`. The Host layer and `createHostRuntime` are in `src/server/hostRuntime.ts` (`HostTelemetryService`, `RunStoreService`); `bootstrapStageflowHost` returns one `runtime` on the Host object (absent when `serveBlocked`). The startup unwind is `src/server/startupUnwind.ts`. Tests: `tests/effect.runEffect.test.ts`, `tests/server.hostRuntime.test.ts`, `tests/server.bootstrap.unwind.test.ts`, `tests/server.shutdown.order.test.ts`, `tests/runtime.stageProcessLauncher.interrupt.test.ts`, `tests/browser.teardownScope.test.ts`, and a case in `tests/mcp.server.sessionInit.test.ts`.

| Package | Status | Done | Parked, with reason |
| --- | --- | --- | --- |
| H1 | done | `runEffectOn` with the same `Cause.squash` mapping; tests for success, typed failure, string failure, defect, layer build failure, `signal` interruption, lazy build and dispose | None |
| H2 | done | Host layer (telemetry emitter and `RunStoreService` from the change-bus-wrapped store) and one `ManagedRuntime.make` in `bootstrapStageflowHost`; disposed after the stage drain and telemetry flush (`afterStageDrain`), at server close when no drain is running, and on a failed launch in `startUiServer` and `startMcpServer` | The layer has no finalizers yet. A disposed `ManagedRuntime` throws on the next run, so dispose must come after `closeStore`: it is not in `createHttpHost`'s `close` handler, because `server.close` can finish before the store is closed |
| H3 | partial | `makeDrainableHost` and `makeDrainableHostFromOptional` take an optional runtime for `closeStore` (wired in `http.ts` and `mcpHost.ts`); `waitRun` takes an optional `runtime` and keeps the full provide without one | `runChangeBus.ts`: the Host runtime holds the wrapped store, so using it inside the wrapper would call the wrapper again; the inner call needs the raw store. The `src/server/*Routes.ts` and `http.ts` call sites receive a `store`, not the Host; passing the runtime through `createOperatorRoutes` is one PR per route file. `waitRun` callers (MCP, A2A, CLI) do not pass a runtime yet |
| H4 | partial | The hand-listed `catch` in `bootstrapStageflowHost` is a `Scope` (`createStartupUnwind`): telemetry (dispose and uninstall), update service, host lock, bound port, runtime, artifact search repair, GC interval, schedule, GitHub poll and email/agent/channel sources register a release when acquired and run in reverse order on failure, then the original error is rethrown. A throwing release is swallowed so the rest still run | The Host stop path still calls the `stop*` functions from `createHttpHost`'s `close` handler: they are returned on the Host object and used by the `serveBlocked` path. Failures before the `try` (restore, telemetry creation, update service) still do not unwind, as before. The mid-startup `catch` for the email mailbox stays |
| H5 | done | `ShutdownController.completeDrain` is one scoped effect (`drainEffect`): stop accepting work, close idle connections, begin `server.close`, `drainActiveStages`, `closeStore`, wait for close or deadline, close all connections, fix the exit code, then `afterStageDrain` (errors ignored). `draining` is reset by a scope finalizer. `HOST_EXIT` codes, `waitUntil`, grace constants and second-signal escalation are unchanged. Order, exit codes 0, 5, 6 and the bounded flush are asserted in `tests/server.shutdown.order.test.ts` | `waitUntil` stays a polling Promise (escalation waiters resolve it from outside; wave 24 X7). A step that throws a non-`Error` value now rejects with `Error("Effect failed")` instead of that value |
| H6 | parked | None | Stage executions are Promises (`track(done)`, `registerResumeUntrack`, `runPipelineDag`), not Effects, and `drainActiveStages` waits on the launcher's child processes, not on those Promises; in in-process mode it returns at once. A `FiberSet` of observer fibers would own nothing (interrupting one does not cancel the Promise), and `FiberSet.awaitEmpty` would change the in-process drain and the meaning of `forced`. Needs the stage execution itself to be an Effect first |
| H7 | done | `launchEffect` (`launch` is `runEffect` of it): the capacity wait and spawn are the acquire, the wait for the worker result is the use, and a non-success exit (interruption) releases by terminating the worker with the existing signals and `DEFAULT_KILL_AFTER_MS` (5000). `terminateChildren` runs a per-child `terminateChild` effect (`concurrency` is the child count). `spawn` stays in the allowlisted file; the queue is unchanged | Nothing in the Host interrupts `launch` yet; the interruption path is reached by callers of `launchEffect` (the test) |
| H8 | partial | `teardownRunBrowsers` is a scope: stage sessions and tabs in the body, then anchors, then profile leases as finalizers (reverse of registration), so a failure in the body still closes anchors and releases leases. One failing anchor no longer stops the remaining anchors (`closeRunAnchor`). `DEFAULT_BEFORE_TEARDOWN_WAIT_MS` and the `only` form are unchanged; Chrome is never signaled | There is no run scope while H6 is parked, so the `runManager.ts` call sites and `beforeBrowserTeardownListeners` are unchanged. The per-stage and per-anchor in-flight dedup maps in `browserTeardown.ts` stay |
| H9 | done | Each MCP session is a child scope of a handler scope (`acquireSession`): its release unsubscribes from the bus, closes the transport (unless the transport is already closing) and closes the server. `close()` closes the handler scope (parallel) and installs a fresh one, so a handler still serves sessions after `close()` as before. Per-request transports and servers still close in their own `finally` | None |
| H10 | survey | `rg "runStoreFromInstance" src`: 67 call sites in 24 files. Moved or runtime-aware: `shutdown.ts` `closeStore`, `waitRun`, the Host layer itself | Not moved (no Host runtime reaches them): `runChangeBus.ts` (see H3); `runManager.ts` (10), `resumeTimedOut.ts` (9), `resumeReconstruct.ts` (9), `stageRunner.ts` (7), `pipelineRunner.ts` (6), `runRetryCoordinator.ts`, `pipelineScheduler.ts`, `stageRecovery.ts`, `runDeletion.ts`, `feedbackLoopDecision.ts`, `scheduleSource.ts`, `githubPollSource.ts`, `emailSource.ts` (Host-side runtime code that is also reached by `sf run` and library callers with only a `store`); `evals/manager.ts` (8), `evals/triage/service.ts`; `server/http.ts`, `server/evalRoutes.ts`; `runread/waitingGates.ts`, `readArtifact.ts`; `hosted/runtime.ts` (library edge, `createHostedRuntime`). Each keeps the full provide until a runtime is passed to its owner |

Known test notes: `tests/server.shutdown.test.ts` "SIGTERM-ignoring worker forces exit 5" fails on the unmodified tree; "idle sf mcp SIGTERM exits 0 quickly" spawns `sf mcp` through `tsx` and times out at 20 s when the machine is loaded (it passes alone). `tests/hosted.runtime.test.ts` "returns timed_out when the run exceeds timeoutMs" is the wave 24 note and is flaky.

## Wave 28 (implemented, with parked spots)

Document: [wave 28](effect-migration-spike-wave28.md). Concurrency state. Wave 24 is in, so C6 and C7 were not blocked; wave 24 had left the `waitRun` loop itself unchanged (only its sleep moved to `sleepWithSignal`). New helper: `src/effect/keyedMutex.ts` (`KeyedMutex`), tested in `tests/effect.keyedMutex.test.ts`.

| Package | Status | Done | Parked, with reason |
| --- | --- | --- | --- |
| C1 | done | `withInProcessMutex` runs on a `KeyedMutex` (a `Semaphore` of one permit per key, removed when the last holder leaves); the `mutexTails` row is removed from `tests/architecture/moduleState.allowlist.json`; the on-disk lock is unchanged. Tests: `tests/effect.keyedMutex.test.ts` (order, parallel keys, failing holder, interrupted waiter, cleanup), `tests/git.cache.test.ts` | The holder is an object field, not a module `Map`, but `cache.ts` still creates one instance at module scope (`pathLocks`) because `ensureBareCache` has a single caller with no Host to pass one |
| C2 | parked | Contract tests added to `tests/runChangeBus.test.ts` (sync, ordered delivery to every listener; unsubscribe; `off`; emit with no listeners) | A `PubSub` hands events to subscriber fibers, so listeners would run after `emit` returns. `emit` must stay synchronous (the store write is followed by an `await` that tests and `waitRun` rely on), and `Subscription` has no synchronous drain. The listener `Set` stays |
| C3 | parked | `tests/util.slidingWindowLimiter.test.ts` pins the Nth+1 refusal, `retryAfterSec`, window expiry and prune | All five callers (`publicChat.ts`, `inbound.ts`, `budget.ts`, `sessionScope.ts`, `http.ts` path) call `take` synchronously outside Effect, and the package says to leave it in that case |
| C4 | done | `waitForCapacity` and `releaseCapacity` use `Semaphore.makeUnsafe(maxActive)` for a finite cap (no semaphore for `Infinity`); a free slot is taken synchronously, a waiter is a forked `take`; `cancelRun` interrupts the run's waiting fibers, which return `false`. `waitQueue` and `slotsHeld` are gone. New tests in `tests/runtime.stageProcessLauncher.interrupt.test.ts` (two slots, four launches, oldest waiter wakes first; cancelled waiters get `cancelled` and hold no slot) | `cancelledRuns` stays a `Set` (read synchronously in three places, a `Ref` would add nothing). Slot release stays in the child exit `cleanup`, not a launch finalizer, as before |
| C5 | parked | None | `submissionsInFlight`, `resumeInFlight` and `retryInFlight` are updated by a synchronous check then set; no update awaits, so there is no race for a `Ref` or `SynchronizedRef.modifyEffect` to remove, and `modifyEffect` would add a tick between the check and the set |
| C6 | done | `waitRun` is a `Stream`: an immediate read, then wakes from a poll (`POLL_INTERVAL_MS`), the `RunChangeBus` of a wrapped store (filtered to the run id, one sliding slot) and a deadline sleep; `Stream.mapEffect` reads and classifies, `Stream.takeUntil` ends on a result. `signal` is passed to the runtime run. Clamp, `aborted`, `already`, progress cadence and error mapping are unchanged; host-down callers have no bus and poll. `tests/runread.waitRun.bus.test.ts`; `tests/mcp.waitRun.test.ts` and the MCP, A2A and CLI wait tests pass | Timeouts are still measured with `Date.now()`, so the timeout test is real-time rather than `TestClock`. Because C2 is parked the bus is the existing listener API through `Stream.callback`, not a `PubSub` |
| C7 | done | `waitingGatesStream(store, runId)`: the current gates, then a re-projection on each `waiting` event for the run; the one-shot `projectWaitingGates` is unchanged. `tests/runread.waitingGatesStream.test.ts` | No MCP or HTTP caller uses the stream yet |
| C8 | parked | None | The flush and heartbeat timers are `setInterval(...).unref()`; a scoped fiber would not be unref'd and could hold the process open, and C2 showed no benefit (wave 24 X5 already kept the intervals) |

Known test notes: the pre-existing failures listed for waves 24, 26 and 27 are unchanged. `tests/git.cache.test.ts` prints `fatal: Needed a single revision` from a fixture git call; it passes.

## Wave 25 (implemented, with parked spots)

Document: [wave 25](effect-migration-spike-wave25.md). Tests and test helpers only; nothing under `src/`, `ui/`, the architecture tests or the socket-leak guard changed. `@effect/vitest` is not added and `vitest` is not upgraded (it peers on vitest 5); tests use `effect/testing` `TestClock` directly.

| Package | Status | Done | Parked, with reason |
| --- | --- | --- | --- |
| Y1 | done | Decision recorded in the wave document: no `@effect/vitest`, no vitest upgrade, `package-lock.json` unchanged | None |
| Y2 | done | `tests/helpers/effectTest.ts`: `runWithTestClock(effect)` and `waitForEffect(condition, { intervalMs, timeoutMs })` (a forked `Effect.sleep` poller driven by a `TestClock.adjust` loop); `tests/effect.testHelpers.test.ts`. `tests/helpers/waitFor.ts` unchanged | None |
| Y3 | partial | `tests/preflight.channelChecks.testClock.test.ts` over `checkStageChannelsEffect`: waits of 500 ms then 1500 ms between transient attempts (checked one millisecond before and at each boundary), the 8000 ms attempt deadline mapping to `CHANNEL_TIMEOUT`, no wait before a non-retryable failure | `waitRun` (runs its own effect on the default clock and measures the timeout with `Date.now()`), `waitingGates` (no time code), github poll and schedule sources (X3 parked, `setInterval`), telemetry emitter (flush and heartbeat are `setInterval`; `unrefSleep` is a `setTimeout`, which `TestClock` does not advance) |
| Y4 | parked | None | `telemetry.pipeline` and `telemetry.featureUsage` drive `setInterval` flush and heartbeat timers and `unrefSleep` deadlines |
| Y5 | parked | None | `email/events.ts` reconnect backoff, `email/triggers.ts` and `runtime/emailSource.ts` are `setTimeout` (X9); `email.events` also fakes only `Date` |
| Y6 | parked | None | `agents/runtime/piRuntime.ts` idle and stall timers, `agent/activityObserver.ts` and the `channels/health.ts` schedule are `setTimeout`; the `withDeadline` inside `health.runCheck` runs on the default clock through `runEffect` |
| Y7 | done | This section; `ui/` unchanged | None |

Files left on `vi.useFakeTimers`, all 15 under `tests/`: `telemetry.pipeline`, `telemetry.featureUsage`, `email.triggers`, `email.recovery`, `email.events`, `agents.runtime`, `agents.runtimeRelease`, `agent.activity`, `channels.health` (sources above), and the six that were never planned to move: `functions.hostQueue`, `identity.contracts`, `server.consoleLogin`, `server.sandbox`, `runtime.stageWorker`, `runstore.evals`. They move when their source accepts a clock or runs as an effect the test can provide `TestClock` to.

Known test notes: the pre-existing failures listed for waves 24, 26 and 27 are unchanged.

## Implemented

Waves 11–28 are implemented on this branch. `npm run typecheck` passes. Public CLI, HTTP, MCP, and YAML signatures were kept at the Promise boundary (`runEffect` / `Effect.tryPromise`).

Call sites outside a package’s named files can still use the raw `RunStore` promise. `src/runstore/sqlite/` was not rewritten. A new I/O module with no package needs a wave 29 document before it is migrated.

## Not a spike

These stay as they are. A package that needs to change them is scoped wrong.

- `ui/`, and the four root modules the console typechecks: `workshopCatalogFilenames`, `runStatusClock`, `guide/cardContract`, `functions/accessDeclaration`.
- `src/runstore/sqlite/`, including migrations. New store methods delegate to the existing `RunStore` interface.
- Product telemetry: `src/telemetry/registry.ts`, consent, the relay, and `posthogSink.ts`. Route wiring in wave 11 may call the existing emitter. It does not add an event.
- `src/evals/stats.ts`, `src/evals/scoring.ts`, `src/evals/compare.ts`.
- Compaction prompt text, `COMPACTION_PROMPT_VERSION`, and the clearing rules in `src/compaction/`.
- `src/owner/ownerScope.ts`.
- `src/types/` and `src/logging/` (redaction).
- Pi and Claude session mechanics in `src/agent/piAdapter.ts` and `src/agent/claudeAdapter.ts`. `runStageViaOpen` already goes through `StagePortService`.
- Public types exported from `src/index.ts`. Internal Effect values stop at the Promise boundary.
- `src/cli.ts` writes to `process.env`.
- `src/errors/`, `src/prompt/`, and `src/util/` when they have no I/O.
