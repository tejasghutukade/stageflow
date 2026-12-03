---
layout: default
title: Effect migration spike, wave 28
---

# Effect migration spike, wave 28

Concurrency state. Mutexes, counters, listener sets and queues are hand-written Promise code today: a mutex built from chained promises in `src/git/cache.ts`, a window of timestamps in `src/util/slidingWindowLimiter.ts`, a slot counter and wait queue in `src/runtime/stageProcessLauncher.ts`, a listener `Set` in `src/runtime/runChangeBus.ts`, a telemetry queue array, and polling loops in `waitRun` and `waitingGates`. This wave moves each onto the Effect primitive that fits. The inventory is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Dependencies: the Stream-based wait packages (C6, C7) need wave 24. There is no wave 24 document in this repository. C6 and C7 do not start until one exists and its packages are in. C1 to C5 do not need it. C4 and C5 also need the Host runtime from [wave 27](effect-migration-spike-wave27.md) (H2 and H6).

Verified against `node_modules/effect` 4.2.0:

| Need | API (4.2.0) |
| --- | --- |
| Mutex or counting limit | `Semaphore.make(permits)` returns `Effect<Semaphore>`. `Semaphore.withPermits(self, n)(effect)`, `withPermit`, `take`, `release`. A scope-less `Effect` that holds a permit releases it on interrupt |
| Mutable value | `Ref.make`, `Ref.get`, `Ref.set`, `Ref.update`, `Ref.modify`. `Ref.modify(f)` takes `(a) => [result, next]` |
| Value updated by an effect | `SynchronizedRef.make`, `get`, `set`, `update`, `updateEffect`, `modify`, `modifyEffect`. Updates are serialized |
| Fan-out | `PubSub.bounded(n)`, `PubSub.unbounded`, `PubSub.dropping(n)`, `PubSub.sliding(n)`, `PubSub.publish`, `PubSub.publishAll`, `PubSub.subscribe` (needs `Scope`), `PubSub.shutdown` |
| Queue | `Queue.bounded(n)`, `Queue.dropping(n)`, `Queue.sliding(n)`, `Queue.unbounded`, `Queue.offer`, `Queue.offerAll`, `Queue.take`, `Queue.takeAll`, `Queue.end`, `Queue.fail`, `Queue.shutdown`. These return an `Effect` that builds the queue |
| Streams | `Stream.fromPubSub`, `Stream.fromSubscription`, `Stream.fromQueue`, `Stream.fromEffectRepeat`, `Stream.unfold`, `Stream.callback`, `Stream.fromAsyncIterable`, `Stream.filter`, `Stream.take`, `Stream.takeUntil`, `Stream.share`, `Stream.runForEach`, `Stream.runCollect`, `Stream.runHead`, `Stream.toQueue`, `Stream.toPubSub` |
| Latch | `Latch` exists as its own module |
| Transactional | `TxSemaphore` exists in the `effect` package. This wave does not use it |
| Time | `Schedule`, `Effect.sleep`, `Effect.timeout`, and `TestClock` from `effect/testing` |

There is no `Effect.makeSemaphore`, `Mutex`, or `Stream.async` in 4.2.0 under those names. Use `Semaphore.make` and `Stream.callback`.

Architecture allowlists, `process.env`, and module-state rules still apply. Do not put Effect in `ui/`. Do not change public types in `src/index.ts`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave28.md.
Do that package only.
```

## Constraints on every package

- **Same observable behavior.** Each primitive replaces one hand-written structure and keeps its contract: FIFO order, the numeric cap, who is woken, and what a cancel does. The package names the test that pins it.
- **Caps stay numeric and come from the existing readers.** `readMaxActiveStageProcesses` and `readMaxActiveStagesPerRun` keep their meaning, including `UNLIMITED_CONCURRENCY` (`Infinity`: no semaphore, no wait). `Semaphore.make(Infinity)` is not used.
- **No per-user data in module-level variables.** `tests/architecture.moduleState.test.ts` stays green. `src/git/cache.ts` `mutexTails` is the allowlisted "path-lock" row. A package that moves it into a Host-owned object removes that row in the same PR, and the test fails until it does.
- **Do not write `process.env`.** Limits are passed in as values.
- **Telemetry keeps its drop-on-failure rules.** In-memory queue only, one attempt, 3 s send timeout, no disk buffer, no retry, drop on failure. Consent is checked at enqueue and again before each batch send. Turning telemetry off clears the queue immediately. A queued event whose consent decision no longer matches is dropped. Telemetry errors do not change runs, exit codes, or operator-visible errors. The run store does not import `src/telemetry/`.
- **Shutdown order from wave 27 holds.** Stage drain first, then the bounded telemetry flush, then uninstall.
- **No `forkDetach`.** A fiber lives in a scope or a `FiberSet`.
- **Public Promise APIs unchanged.** `runEffect` (no runtime) still works. A runtime is passed in when the Host owns the state.
- **Tests use `TestClock`** for time. Fork, then `TestClock.adjust`. No wall-clock sleeps.

## Survey

| Area | Today | Primitive |
| --- | --- | --- |
| `src/git/cache.ts` `mutexTails` | `Map<string, Promise>` of chained gates per key (`withInProcessMutex`), then an on-disk `withExclusiveLock`. Cleans the entry when it is the last tail. `resetBareCacheStateForTests` clears it | `Semaphore.make(1)` per key, in a keyed holder with the same cleanup. The on-disk lock stays |
| `src/util/slidingWindowLimiter.ts` | `Map<string, number[]>`, `take(key, limit, now)` returns `ok` or `retryAfterSec`, prunes once per window. Pure and synchronous | `Ref` holding the map, `Ref.modify` for `take`. Only if a caller already runs in Effect. Otherwise leave it |
| `src/runtime/stageProcessLauncher.ts` | `slotsHeld`, `waitQueue`, `cancelledRuns`, recursive `waitForCapacity`. A cancel resolves waiters with `true` | `Semaphore.make(maxActive)` plus a cancelled-run set in a `Ref`. Cancel interrupts waiters |
| `src/runtime/runManager.ts` `AdmissionQueue` | In-memory queue of queued runs by project root, with `dequeueNext(blockedRoots, blockedCallers)`, `requeueFront`, `remove`, rebuilt from persisted `queued` rows | Not a plain `Queue`: it is keyed, skips blocked roots and requeues at the front. Keep the class. At most wrap its state in a `Ref` |
| `src/runtime/stageConcurrency.ts` | Only env readers and constants. It holds no admission state | Do not convert. Admission caps live in `runManager.ts` and `stageProcessLauncher.ts` |
| `src/runtime/runChangeBus.ts` | `Set` of listeners, `emit` copies the Set and isolates throws. `on` returns an unsubscribe | `PubSub.dropping` or `PubSub.sliding` plus a `Stream.fromPubSub` view. The sync `emit(event)` stays |
| `src/telemetry/emitter.ts` | Plain array `queue`, `TELEMETRY_MAX_QUEUE_EVENTS`, `TELEMETRY_MAX_BATCH_EVENTS`, an interval timer, `flush`. Shutdown already uses `acquireRelease` and `Effect.raceFirst` | Keep the array. Only the timer and flush loop may move to a scoped fiber. Do not change the registry or consent |
| `src/runread/waitRun.ts` | `while (true)` loop: read the run, classify, `sleepAbortable`. Honors `signal`, clamps timeout, reports progress | `Stream` of run projections ended by `Stream.takeUntil` and a timeout. Needs wave 24 |
| `src/runread/waitingGates.ts` | `projectWaitingGates` reads the store on demand | A `Stream` view over `RunChangeBus`. Needs wave 24 |

## Packages

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | C1 | `src/git/cache.ts` `mutexTails`: per-key `Semaphore` in a Host-owned holder, and removal of the module-state row | Wave 27 H2 is in |
| 2 | C2 | `src/runtime/runChangeBus.ts` listener `Set`: `PubSub` behind the existing `on`, `off`, `emit` | C1 |
| 3 | C3 | `src/util/slidingWindowLimiter.ts`: `Ref` state, only for the callers that already run in Effect. One caller per PR | C1 |
| 4 | C4 | `src/runtime/stageProcessLauncher.ts` capacity: `Semaphore` and cancel by interrupt | Wave 27 H7 is in |
| 5 | C5 | `src/runtime/runManager.ts` in-flight maps and sets (`resumeInFlight`, `retryInFlight`, `submissionsInFlight`): `Ref` or `SynchronizedRef` where an update awaits. `AdmissionQueue` stays | Wave 27 H6 and C4 |
| 6 | C6 | `src/runread/waitRun.ts` as a `Stream` over `RunChangeBus` with a poll fallback | Wave 24 is in, and C2 |
| 7 | C7 | `src/runread/waitingGates.ts` and the MCP and HTTP wait callers that read it | C6 |
| 8 | C8 | `src/telemetry/emitter.ts` flush timer as a scoped fiber, queue unchanged | C2. Optional |

### C1

**Owns.** `withInProcessMutex`, `mutexTails`, `resetBareCacheStateForTests`, and the row `"src/git/cache.ts": { "mutexTails": "path-lock" }` in `tests/architecture/moduleState.allowlist.json`.

**Change.** A keyed holder created by the Host (or by the caller of `ensureBareCache`) maps a cache path to a `Semaphore.make(1)`. `withPermits(1)` wraps the work. The entry is removed when no one waits. The on-disk `withExclusiveLock` and stale-lock reclaim stay as they are.

**Leave.** `fs` calls (the file is on the boundaries allowlist and stays there). `acquireExclusiveLock`, `tryReclaimStaleLock`, and the stale threshold. `setBareCacheRemoteUrlOverrideForTests`, which is also module state and keeps its own row.

**Verify.** `tests/git.cache*.test.ts`: two concurrent `ensureBareCache` calls on one path run one at a time and in call order. Two on different paths run in parallel. A failing first call does not block the second. `tests/architecture.moduleState.test.ts` passes with the row removed. `npm run typecheck`.

**Done.** No module-level mutex map for the repository path lock.

### C2

**Owns.** `RunChangeBus` internals only.

**Change.** A `PubSub` holds events. `on(listener)` subscribes in a scope and returns an unsubscribe that closes that scope. `emit` stays synchronous and never blocks a store write: use a bounded `dropping` or `sliding` PubSub and `PubSub.publish`. A throw in one listener does not reach the others.

**Leave.** `wrapRunStoreWithChangeBus`, its markers, and the order (store write, then emit). Event kinds (`created`, `status`, `waiting`). Who subscribes.

**Verify.** `tests/runtime.runChangeBus*.test.ts`: every listener sees each event in order, an unsubscribed listener sees none, a throwing listener does not stop the rest, `emit` with no listeners is a no-op. A burst larger than the capacity does not block the writer.

**Done.** Same `RunChangeBus` API, no listener `Set`.

### C3

**Owns.** `SlidingWindowLimiter` and, one per PR, the callers in `src/agents/webChat/publicChat.ts`, `src/agents/communications/inbound.ts`, `src/genui/budget.ts`, `src/artifacts/sessionScope.ts`, and `src/server/http.ts`.

**Change.** State in a `Ref`, `take` through `Ref.modify`. The class keeps a synchronous `take` for callers that are not in Effect, or the caller is not converted in this package.

**Leave.** Window length, the `retryAfterSec` formula, the prune cadence. A restart forgives everyone.

**Verify.** `tests/util.slidingWindowLimiter*.test.ts` with injected `now`: the Nth+1 hit inside the window is refused with the same `retryAfterSec`, a hit after the window passes, prune removes empty keys.

**Done.** Same results for the same inputs.

### C4

**Owns.** `waitForCapacity`, `releaseCapacity`, `waitQueue`, `slotsHeld`, `cancelledRuns` in `stageProcessLauncher.ts`.

**Change.** A `Semaphore.make(maxActive)` for a finite cap. An unlimited cap takes no permit. A queued launch waits on `take`. `cancelRun` marks the run in a `Ref` and interrupts its waiting fibers, which return `false` as today. Release is a finalizer of the launch, so a crash or interrupt frees the slot.

**Leave.** FIFO wake order. `maxActive` from `readMaxActiveStageProcesses`. `spawn`, signals, and OOM mapping (wave 27 H7).

**Verify.** `tests/runtime.stageProcessLauncher*.test.ts`: with `maxActive = 2` and four launches, two run and two wait, and a finished launch wakes the oldest waiter. A cancelled run's waiters get `false`. No slot leaks after a failed spawn.

**Done.** No manual counter or waiter array.

### C5

**Owns.** The in-flight collections named above, one per PR.

**Change.** Where an update must await (for example `submissionsInFlight` holds a promise per request hash), use `SynchronizedRef.modifyEffect`. Where it is a plain membership set, leave it unless a `Ref` removes a race.

**Leave.** `AdmissionQueue` and its fairness rules, `active`, `schedulingHalts`, `checkoutLeases`, `provisionalIds`, `updateHeldRuns`, `acceptingWork`, `retryStartWaiters`. Idempotent submission behavior (`requestHash`) and its conflict result. Per-caller quotas and `maxQueued`.

**Verify.** `tests/runtime.runManager*.test.ts` for duplicate submit, resume and retry races, and queue-full refusal.

**Done.** The named collections have one update path each.

### C6

**Owns.** `src/runread/waitRun.ts`.

**Change.** Build a `Stream` of projections: a `Stream.fromPubSub` view of `RunChangeBus` for the run id, merged with a `Stream.fromEffectRepeat` poll on the existing interval as a fallback, ended by `Stream.takeUntil(classifyWaitWake)` and an `Effect.timeout`. `waitRun` stays an async function and returns the same `WaitRunResult`.

**Leave.** `clampTimeoutMs` and its 400 error. `aborted` mapping from `signal`. Progress reporting cadence. `until` semantics (`any`, `waiting`, `terminal`) and the `already` result. `mapStoreLookupError` and status codes. Host-down `sf runs` behavior, which has no bus and keeps polling.

**Verify.** `tests/runread.waitRun*.test.ts`, MCP and HTTP wait tests, and `tests/cli.runs*.test.ts`. A test that a run already waiting returns `already`. A timeout test using `TestClock`.

**Done.** Same results and same HTTP, MCP, and CLI output.

### C7

**Owns.** `projectWaitingGates` callers that need a live view.

**Change.** An optional `Stream` of waiting gates for a run, fed by `RunChangeBus` events of kind `waiting`. The existing one-shot function stays.

**Leave.** Gate projection fields. Eval sessions stay hidden wherever a list is built.

**Verify.** `tests/runread.waitingGates*.test.ts` and the MCP wait-for-gate tests.

**Done.** One projection, one-shot and streamed.

### C8

**Owns.** The flush timer and heartbeat in `createTelemetryEmitter`.

**Change.** Run the interval as a scoped fiber. Dispose closes the scope.

**Leave.** The queue array and its caps, `enqueue` and drop rules, `sendBatch`, the 3 s send timeout, consent checks at enqueue and flush, `clearQueue`, `shutdown`, `TELEMETRY_SHUTDOWN_TIMEOUT_MS`. No event or property is added.

**Verify.** `tests/telemetry.emitter*.test.ts` with `createFakeTelemetrySink()`: consent off clears the queue, a failing sink drops the batch and does not retry, shutdown returns within the bound. `tests/telemetry.relay.test.ts`.

**Done.** Behavior matches. Do not start this if C2 shows no benefit.

## Don't convert

- `src/runtime/stageConcurrency.ts`. Env readers and constants only.
- `AdmissionQueue` ordering and `dequeueNext`.
- The on-disk lock in `src/git/cache.ts`.
- The telemetry queue array, caps, consent logic, registry, relay, and sink. Telemetry stays drop-on-failure.
- `src/runstore/sqlite/`. SQLite serializes writes itself.
- `submissionsInFlight` result semantics.
- The CLI's host-down polling in `sf runs`.
- Any queue that crosses a process boundary (stage worker protocol).
- `ui/`.

## Shared verification

`npm run typecheck`, `npm test`, `npm run ui:test`. `tests/architecture.moduleState.test.ts`, `tests/architecture.boundaries.test.ts`, `tests/architecture.processEnv.test.ts`. A new primitive wrapper in `src/` ships with a test that fixes its ordering and cancel behavior.

## After C8

Re-read [effect-migration-remaining.md](effect-migration-remaining.md). If a hand-written mutex, counter or listener set remains in `src/`, add it to this list rather than a new document.
