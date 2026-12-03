---
layout: default
title: Effect migration spike, wave 27
---

# Effect migration spike, wave 27

Host runtime and scoped lifetimes. Today every migrated call builds its own layer (`Effect.provide(runStoreFromInstance(store))`, 89 references across `src/`) and each long-lived piece (stage fibers, shutdown, MCP sessions, browser teardown, child processes) tracks its own lifetime by hand. This wave builds one `ManagedRuntime` per Host and moves lifetimes onto scopes. The inventory is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Waves 24–26 have no document in this repository. This wave does not depend on them.

Verified against `node_modules/effect` 4.2.0:

| Need | API (4.2.0) |
| --- | --- |
| One runtime from one layer | `ManagedRuntime.make(layer, options?)` takes `Layer<R, ER, never>` and returns `ManagedRuntime<R, ER>`. The layer builds on first use, not at `make` |
| Run on it | `runtime.runPromise`, `runtime.runPromiseExit`, `runtime.runFork`, `runtime.runSync`. Each takes `(effect, options?: Effect.RunOptions)` |
| Tear it down | `runtime.dispose(): Promise<void>` and `runtime.disposeEffect`. Disposal closes the layer scope, which runs finalizers in reverse order of acquisition |
| Read the context | `runtime.contextEffect`, `runtime.context()` |
| Detect one | `ManagedRuntime.isManagedRuntime(input)` |
| Run with a context you already hold | `Effect.runPromiseWith(context)` and `Effect.runForkWith(context)` |
| Build a service | `Layer.effect(Service, effect)`. `Layer.effect` removes `Scope` from the requirements, so the acquiring effect may use `Effect.acquireRelease`. `Layer.succeed` and `Layer.sync` for plain values. `Layer.provide`, `Layer.provideMerge`, `Layer.merge`, `Layer.mergeAll`, `Layer.fresh` to compose. `Layer.build` and `Layer.launch` exist. There is no `Layer.scoped` in 4.2.0: do not write it |
| Resources | `Effect.acquireRelease(acquire, (a, exit) => release)`, `Effect.acquireUseRelease`, `Effect.addFinalizer`, `Effect.scoped`, `Effect.scopedWith` |
| Scopes | `Scope.make(strategy?)`, `Scope.fork`, `Scope.addFinalizer`, `Scope.close(scope, exit)`, `Scope.use`. Finalizer strategy is `"sequential"` or `"parallel"` |
| Fibers in a scope | `Effect.forkScoped`, `Effect.forkIn(scope)`, `Effect.forkChild`. `Effect.forkDetach` is banned by `effect-migration.md` |
| Fiber collections | `FiberSet.make()` needs `Scope`. `FiberSet.run`, `add`, `addUnsafe`, `size`, `join`, `awaitEmpty`, `clear`, `runtime`. `FiberMap` has the keyed form. Closing the scope interrupts every member |

`ManagedRuntime` is the Effect 4 name. Do not use `Runtime.make` or `ManagedRuntime.fromLayer` from older posts.

Architecture allowlists, `process.env`, and module-state rules still apply. Do not put Effect in `ui/`. Do not rewrite `src/runstore/sqlite/`. Do not change public types in `src/index.ts`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave27.md.
Do that package only.
```

## Constraints on every package

- **No module-level runtime.** A `ManagedRuntime` is created by `bootstrapStageflowHost` (or a test) and held on the Host object. It is never created at import time and never stored in a module variable. `tests/architecture.moduleState.test.ts` stays green with no new row in `tests/architecture/moduleState.allowlist.json`.
- **`runEffect` without a runtime still works.** `src/effect/runEffect.ts` keeps its one-argument form (`Effect.runPromiseExit`) and the `Cause.squash` mapping. A second optional argument, or a sibling `runEffectOn(runtime, effect)`, uses `runtime.runPromiseExit` and the same mapping. Callers outside the Host (CLI local store, tests, library users of `src/index.ts`) keep passing a full `Effect.provide`.
- **The runtime is passed in, not found.** Host code takes the runtime (or an `Effect`-returning function bound to it) as an argument. No ambient lookup.
- **No `process.env` write.** The Host layer reads values the bootstrap already resolved. `readMaxActiveStageProcesses(process.env)` stays where it is until a package passes an already-captured record.
- **CLI local store stays telemetry-free.** The CLI's `sf run` store never gets a Host layer and `onRunTerminal` is never wired there. Telemetry is a Host layer member only.
- **Shutdown order is fixed:** stop accepting work, drain stages, close the store, close the server, then `afterStageDrain` (telemetry flush bounded by `TELEMETRY_SHUTDOWN_TIMEOUT_MS`, then uninstall). Layer finalizer order must reproduce this. Telemetry is acquired before the stage services so it is released after them. The exit code is fixed before the flush and a flush failure does not change it.
- **Public Promise APIs unchanged.** `RunManager`, `DrainableHost`, `ShutdownController`, `McpHttpHandler`, `StageProcessLauncher` keep their method signatures. Internal Effect values stop at those edges.
- **`runEffect` error mapping is unchanged.** `Cause.squash`, then `Error`.
- **Secrets and codes.** Finalizers and `Effect.log` scrub as the code they replace does. A release that fails logs a code, never a path or a body.

## Survey

| Area | What it does today | Wave 27 reading |
| --- | --- | --- |
| `src/effect/runEffect.ts` | `Effect.runPromiseExit`, squash to `Error`. No runtime | Add the runtime-aware sibling. Keep the original |
| `src/runstore/runStoreEffect.ts` | `RunStoreService` (a `Context.Service`) and `runStoreFromInstance(store)`, a `Layer` built per call | Becomes one member of the Host layer. `runStoreFromInstance` stays for callers with no runtime |
| `src/runtime/runChangeBus.ts` | `wrapRunStoreWithChangeBus` calls `runEffect(... Effect.provide(runStoreFromInstance(store)))` inside `updateRunStatus` | First per-call provide to move. The listener Set itself is wave 28 |
| `src/server/bootstrap.ts` (1075 lines) | Builds telemetry, store, `RunChangeBus`, `RunManager`, artifacts, sources. The `catch` at the end hand-lists `updateService.dispose()`, `telemetry.dispose()`, `uninstallHostTelemetry`, `stopArtifactSearchRepair`, `stopGcInterval`, `stopScheduleSource`, `stopGithubPollSource`, `stopEmailSource`, `server.close`, `hostLock.release` | The hand-written unwind is the acquire/release list the layer replaces |
| `src/server/shutdown.ts` | `ShutdownController` and `DrainableHost`. `makeDrainableHost.closeStore` provides `runStoreFromInstance` per call. Signals, a 25 ms polling `waitUntil`, and `escalateWaiters` | Drain stays a Promise API. `closeStore` moves to the runtime. The polling wait can become a `Deferred` plus `Effect.timeout` in H5 |
| `src/runtime/runManager.ts` (4539 lines) | `active`, `submissionsInFlight`, `resumeInFlight`, `retryInFlight` maps and sets, `acceptingWork` flag, `drainActiveStages`, `shutdownListeners`. Stage work is Promises | Stage fibers get one `FiberSet`. Do not rewrite scheduling, admission order, or the maps' meaning |
| `src/runtime/*Effect.ts` | Only `triggerSourceEffect.ts` has that name. Other Effect use is inline in `stageRunner.ts`, `pipelineRunner.ts`, `pipelineScheduler.ts` and friends | Same inline `runEffect` pattern. The package list below names files, not a glob |
| `src/runtime/stageProcessLauncher.ts` | `active` map of tracked children, `waitQueue`, `slotsHeld`, `cancelledRuns`, `terminateChildren` with `killAfterMs`, `signalProcessGroup` | Child lifetime as `acquireRelease`. The capacity queue is wave 28 (C4) |
| `src/browser/browserTeardown.ts` | `closeBrowserSession`, `teardownStageBrowser`, `closeRunAnchors`, `teardownRunBrowsers`. Never signals Chrome | One teardown order per run. Release runs once. No signal to Chrome |
| `src/mcp/server.ts` | `createMcpHttpHandler` keeps `sessions` Map. `close()` closes every session. Per-request transport and server closed in `finally` or `catch` | Session as `acquireRelease`. A per-request server stays request-scoped |
| `src/telemetry/emitter.ts` | `shutdown()` and `shutdownHostTelemetry` already use `Effect.scoped`, `acquireRelease`, `Effect.raceFirst` and a bounded sleep | Reference pattern. Wrap, do not rewrite |

## Packages

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | H1 | `src/effect/runEffect.ts`: the runtime-aware entry point and its test. No Host change | Wave 23 is in |
| 2 | H2 | A Host layer module under `src/effect/` (or `src/server/`) that builds `RunStoreService` from the Host's store and the telemetry emitter as a layer, and `ManagedRuntime.make` in `bootstrapStageflowHost`. No caller moved yet | H1 |
| 3 | H3 | Replace per-call `Effect.provide(runStoreFromInstance(store))` with the runtime in the Host-owned callers: `runChangeBus.ts`, `shutdown.ts` `closeStore`, `runread/waitRun.ts`, and the `src/server/*Routes.ts` that receive the Host. One file per PR | H2 |
| 4 | H4 | `src/server/bootstrap.ts` startup unwind: move the hand-listed `catch` cleanup into acquired resources, and add `runtime.dispose()` to host stop. One resource group per PR | H3 |
| 5 | H5 | `src/server/shutdown.ts`: express the drain sequence as one scoped effect behind the existing `ShutdownController` methods. Keep `HOST_EXIT` values, `waitUntil` semantics, and escalation | H4 |
| 6 | H6 | `src/runtime/runManager.ts` stage fibers: a `FiberSet` owned by the manager scope for stage executions. `stopAcceptingWork` and `drainActiveStages` keep their signatures | H5 |
| 7 | H7 | `src/runtime/stageProcessLauncher.ts` child lifetime: spawn as `acquireRelease`, release is `terminateChildren`. The spawn stays in the allowlisted file | H6 |
| 8 | H8 | `src/browser/browserTeardown.ts` and its callers in `runManager.ts` (`beforeBrowserTeardownListeners`): teardown as finalizers on the run scope | H6 |
| 9 | H9 | `src/mcp/server.ts` session map: session as a scoped resource, `close()` closes the scope | H4 |
| 10 | H10 | Re-read `src/` for per-call `Effect.provide(runStoreFromInstance(...))` left outside the Host. Each is moved or listed as a library or CLI edge that keeps the full provide | H3, H6–H9 |

### H1

**Owns.** `src/effect/runEffect.ts` and `tests/effect.runEffect.test.ts` (or the existing test for it).

**Change.** Add `runEffectOn(runtime, effect)` using `runtime.runPromiseExit`, with the same `Cause.squash` mapping. Keep `runEffect(effect)`. The runtime type is `ManagedRuntime.ManagedRuntime<R, ER>`. A failure in the layer build (`ER`) maps to `Error` like any other.

**Leave.** Every caller.

**Verify.** Tests: success, typed failure, defect, layer build failure, interruption via `signal` in `RunOptions`. `runEffect` with no runtime behaves as before. `npm run typecheck`.

**Done.** One helper pair, one mapping.

### H2

**Owns.** The Host layer module and the one `ManagedRuntime.make` in `bootstrapStageflowHost`.

**Change.** Layers: `RunStoreService` from the already-wrapped store (after `wrapRunStoreWithChangeBus`), and any later service as its own `Layer.effect`. Compose with `Layer.mergeAll` or `Layer.provideMerge`. The runtime is returned on the started Host object, with a `dispose` wired to Host stop. Do not build the layer at `make`. The first `runPromise` builds it.

**Leave.** The CLI. `src/index.ts`. The telemetry env snapshot, consent and sink wiring. Model access.

**Verify.** `tests/server.*.test.ts` that boots a Host. A test that a Host built and disposed twice in one process does not share a layer. `tests/architecture.moduleState.test.ts` and `tests/architecture.processEnv.test.ts`. `npm run typecheck`.

**Done.** One runtime per Host, none at module scope.

### H3

**Owns.** One file per PR of the callers named in the table.

**Change.** `Effect.provide(runStoreFromInstance(store))` becomes `runEffectOn(runtime, ...)` where the Host passes the runtime. A function that can be called with no Host (`waitRun` from the CLI or MCP with only a store) keeps the full provide when no runtime is passed.

**Leave.** `RunStore` method behavior. The store wrapper's emit order (store write, then bus emit).

**Verify.** `tests/runtime.runChangeBus.test.ts`, `tests/server.shutdown*.test.ts`, `tests/runread.waitRun*.test.ts`, or the closest. `npm run typecheck`.

**Done.** No Host-owned file provides the store layer per call.

### H4

**Owns.** `src/server/bootstrap.ts`, one resource group per PR (telemetry, GC interval, schedule source, GitHub poll, email source, artifact search repair, update service, port, host lock).

**Change.** Each `stop*` becomes a release. A failure halfway through startup runs the releases for what was acquired, in reverse order, and then rethrows the original error. The Host stop path calls `runtime.dispose()`.

**Leave.** Which resources exist and their startup order. `host_started` is emitted once, as now. Telemetry stays opt-in and off by default.

**Verify.** `tests/server.bootstrap*.test.ts`. A test that makes a late startup step throw and asserts the earlier stop functions ran once. `tests/globalSetup.socketLeakGuard.ts` stays green. `npm run typecheck`.

**Done.** The `catch` block no longer lists cleanups by hand for the groups moved.

### H5

**Owns.** `src/server/shutdown.ts`.

**Change.** `completeDrain` becomes one scoped effect: `stopAcceptingWork`, close idle connections, begin `server.close`, `drainActiveStages`, `closeStore`, wait for close or deadline, close all connections, fix the exit code, then `afterStageDrain`. `ShutdownController` keeps `install`, `uninstall`, `notifySignal`, `whenDrained`, `beginDrain`, `isDraining`. Signal handling stays `process.on`.

**Leave.** `HOST_EXIT` codes (0, 5, 6). `parseShutdownGraceMs`, `workerBudgetMs`, `CHECKPOINT_RESERVE_MS`, `ESCALATION_CHECKPOINT_MS`. The second-signal escalation. A throw in `afterStageDrain` does not change the exit code.

**Verify.** `tests/server.shutdown*.test.ts` with `TestClock` for the deadline cases. A test that telemetry flush runs after `drainActiveStages` resolves and never before. A test that a flush that never settles returns within `TELEMETRY_SHUTDOWN_TIMEOUT_MS`.

**Done.** Order and exit codes are asserted in one test.

### H6

**Owns.** `src/runtime/runManager.ts` stage execution fibers.

**Change.** A `FiberSet` is created in the manager's scope. Stage runs are added with `FiberSet.run`. `drainActiveStages` waits on `FiberSet.awaitEmpty` bounded by `deadlineMs` and `isEscalated`, and returns `{ forced }` as now. `forced` is true when the deadline passes with fibers still running. Closing the scope interrupts the rest. No `forkDetach`.

**Leave.** Admission order, `maxConcurrent`, `maxQueued`, per-caller quotas, the `active` map's contents, `schedulingHalts`, `provisionalIds`, resume and retry coordination, `shutdownListeners`. Do not split the file in this package.

**Verify.** `tests/runtime.runManager*.test.ts` that cover drain, forced drain, and cancel. A test that interrupting a run interrupts its stage fiber and runs the stage's release. `npm run typecheck`.

**Done.** One owner for stage fibers. `drainActiveStages` results match.

### H7

**Owns.** `src/runtime/stageProcessLauncher.ts` child lifetime.

**Change.** A spawned worker is an `acquireRelease`. Release sends the existing signals (`signalProcessGroup`, then SIGKILL after `killAfterMs`) and waits for exit. Interrupting a stage runs release.

**Leave.** `spawn` and `child_process` stay in this allowlisted file. Worker protocol (`stageWorkerProtocol.ts`). OOM mapping to `worker_oom_killed`. Env passed to the child. The capacity queue (wave 28, C4).

**Verify.** `tests/runtime.stageProcessLauncher*.test.ts` with the fake worker. A test that a cancelled run leaves no child. `npm run typecheck`.

**Done.** No path leaves a child unreleased.

### H8

**Owns.** `src/browser/browserTeardown.ts` and the teardown call sites in `src/runtime/runManager.ts`.

**Change.** Run-level teardown runs as a finalizer of the run scope, after the run's stage fibers are interrupted. `before teardown` listeners keep their bounded wait (`DEFAULT_BEFORE_TEARDOWN_WAIT_MS`).

**Leave.** Chrome is never signaled. The stage browser env is computed once, persisted and reused. YAML carries no path or scope. Owner scope comes from the run's stored owner. `BrowserRunner` stays injectable.

**Verify.** `tests/browser.teardown*.test.ts` and `tests/globalSetup.socketLeakGuard.ts`. A test that a failure halfway through teardown still closes the remaining anchors.

**Done.** No socket directory is left after a cancelled run.

### H9

**Owns.** `src/mcp/server.ts` session handling in `createMcpHttpHandler`.

**Change.** A session is acquired with `acquireRelease`: release closes the transport and the server, ignoring close errors as now. `close()` closes the scope. Per-request handlers keep closing their own transport and server.

**Leave.** Tool registration (`withToolDefaults`). Session id handling and `onsessionclosed`. Stateless mode (`resolveMcpStateless`).

**Verify.** `tests/mcp.server*.test.ts`. A test that `close()` with open sessions closes each exactly once.

**Done.** One close path for sessions.

### H10

**Owns.** Read-only survey, then one PR per leftover.

**Change.** `rg "runStoreFromInstance" src` and list each use as moved, or as a CLI, library, or test edge. Update this document and [effect-migration-remaining.md](effect-migration-remaining.md) with the result.

**Leave.** The CLI's local store path.

**Verify.** The count of Host-owned per-call provides is zero. `npm run typecheck`, `npm test`, `npm run ui:test`.

**Done.** Every remaining provide is a named edge.

## Don't convert

- `src/runstore/sqlite/` and its migrations.
- The CLI local-store path (`sf run`, `sf runs`, `sf validate`). It keeps `runEffect` with a full provide and no Host layer.
- `src/index.ts` exports (`runPipeline`, `startPipeline`, `createHostedRuntime`, `createRunStore`).
- `src/telemetry/registry.ts`, consent, the relay, `posthogSink.ts`, and the emitter's queue rules. Wave 28 owns queue changes.
- Pi and Claude session mechanics (`piAdapter.ts`, `claudeAdapter.ts`).
- `src/models/modelAccess.ts` and `localModelAccess.ts`. One model runtime.
- Stage worker protocol and the stage worker's own process.
- Process-level `process.on("SIGTERM" | "SIGINT")` registration. Only what it triggers moves.
- `HOST_EXIT` codes and `SHUTDOWN_GRACE_MS_ENV`.
- `ui/`.

## Shared verification

`npm run typecheck`, `npm test`, `npm run ui:test`. `tests/architecture.boundaries.test.ts`, `tests/architecture.moduleState.test.ts`, `tests/architecture.processEnv.test.ts`. Add no allowlist row without a PR note that it is a new adapter.

## After H10

Re-read [effect-migration-remaining.md](effect-migration-remaining.md). If a Host-owned file still builds its own store layer per call, add it to H10 rather than a new package. Wave 28 ([effect-migration-spike-wave28.md](effect-migration-spike-wave28.md)) starts from the Host runtime this wave produces.
