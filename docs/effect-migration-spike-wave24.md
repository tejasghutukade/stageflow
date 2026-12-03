---
layout: default
title: Effect migration spike, wave 24
---

# Effect migration spike, wave 24

Effect time: `Schedule`, timeout, sleep, and interruption. Hand-rolled polling, sleeps, `setTimeout` waiters, `AbortController` plus `Promise.race` timeouts, and backoff loops that waves 0–23 did not move. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Waves 0–23 moved awaited I/O onto `runEffect` and the `*Service` wrappers. They did not touch time. A few sites already use Effect time (`Effect.sleep` in `src/browser/containerBrowserHost.ts`, `Effect.raceFirst` and a `boundedSleep` built on `Effect.callback` in `src/telemetry/emitter.ts`, an `Effect.gen` retry loop in `src/preflight/channelChecks.ts` that still sleeps with `setTimeout`). This wave makes those sites use the same few primitives and leaves every other timer alone.

Architecture allowlists, `process.env`, and module-state rules still apply. Do not put Effect in `ui/`. Do not rewrite `src/runstore/sqlite/`. Do not change public types in `src/index.ts`. A package changes how a wait is expressed. It does not change how long it waits, what it returns, or what it throws.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave24.md.
Do that package only.
```

## Effect 4.2.0 names to use

Checked against `node_modules/effect` 4.2.0 (`dist/Effect.d.ts`, `dist/Schedule.d.ts`, `dist/Cause.d.ts`, `dist/testing/TestClock.d.ts`) and by running them. Import from `"effect"` unless a path is shown. Do not use an Effect 3 name.

| Need | Exact 4.2.0 API | What was verified |
| --- | --- | --- |
| Sleep | `Effect.sleep(duration)`; `Effect.delay(effect, duration)` | Takes `Duration.Input` (a number is milliseconds). Uses the context `Clock`. |
| Abortable sleep | `Effect.runPromise(effect, { signal })` and `Effect.runPromiseExit(effect, { signal })`. `RunOptions` is `{ signal?: AbortSignal; scheduler? }` | Aborting the signal while `Effect.sleep` waits interrupts the fiber: the exit is a failure and `Cause.hasInterrupts(exit.cause)` is true. A signal already aborted before the call also ends in a failed exit. |
| Typed deadline | `Effect.timeout(effect, duration)` fails with `Cause.TimeoutError`. Test it with `Cause.isTimeoutError(u)` | The source is interrupted. The result waits for the source's finalizers. |
| Deadline as data | `Effect.timeoutOption(effect, duration)` gives `Option`. `Effect.timeoutOrElse` runs a fallback | `timeoutOption` returned `None` on expiry. |
| Retry | `Effect.retry(effect, policy)`. The policy is a `Schedule`, or `{ schedule, times, while, until }` | `{ schedule: Schedule.spaced(30), times: 2 }` ran the effect 3 times and waited about 60 ms. The first run is not a retry. Defects are not retried. |
| Repeat on success | `Effect.repeat(effect, policy)` with the same option names. `Effect.forever` | Stops at the first failure. The first run is not a repeat. |
| Schedules | `Schedule.spaced(d)`, `Schedule.fixed(d)`, `Schedule.exponential(base, factor?)`, `Schedule.recurs(n)`, `Schedule.during(d)`, `Schedule.upTo`, `Schedule.jittered`, `Schedule.modifyDelay`, `Schedule.addDelay`, `Schedule.windowed(d)`, `Schedule.once`, `Schedule.passthrough`, `Schedule.cron` | All are exports of `dist/Schedule.d.ts`. There is no `Schedule.both`, `either`, `andThen`, `take`, `while`, or `elapsed` export in 4.2.0; use the `{ times, while, until }` options or `modifyDelay`. |
| Race | `Effect.race` (first success), `Effect.raceFirst` (first exit), `Effect.raceAll` | Losers are interrupted and awaited, including their finalizers. |
| Callback with cleanup | `Effect.callback((resume, signal) => cleanup?)` | `signal` is a real `AbortSignal`. A returned `Effect.sync` runs on interruption. This is what `boundedSleep` in `telemetry/emitter.ts` uses to `unref` a timer. |
| Promise thunk with signal | `Effect.tryPromise({ try: (signal) => …, catch })` and `Effect.promise((signal) => …)` | The signal aborts only when the thunk declares it as a plain parameter. `(...args)` and `(signal = x)` receive `undefined`. |
| Tests | `import * as TestClock from "effect/testing/TestClock"`; `TestClock.layer()`, `TestClock.adjust(duration)` | The path resolves. Fork the fiber, then `adjust`. |

Behaviors that differ from the hand-rolled code and that every package must check:

- **`Schedule.jittered` scales by 0.8 to 1.2.** `src/email/events.ts` uses 0.5 to 1.0 of a ceiling. `src/channels/health.ts` uses `1 ± jitter` with a configurable `jitter` and `random`. Neither is `Schedule.jittered`. Keep their formulas inside `Schedule.modifyDelay`, or leave them as a plain function.
- **`Schedule.fixed` is not `setInterval` with an in-flight skip.** After an overrun `fixed` runs again immediately. The existing sources drop the tick instead (`if (this.inFlight) return`). `Schedule.spaced` waits after the action ends, which is a third behavior. A package that moves a poller names which of the three the old code had and keeps it.
- **`Effect.retry` and `Effect.repeat` run the effect once first.** `retryDelaysMs: [500, 1500]` means up to three attempts and two waits. `Schedule.recurs(2)` or `times: 2` matches that. `times: 3` does not.
- **`Effect.timeout` interrupts and then waits for cleanup.** `Promise.race` against a timer abandons the loser. If the loser is a Promise that ignores the signal, the old code returned on time and the new code may not.
- **A sleeping fiber is not `unref`'d.** An `unref()` interval does not keep the process alive. An `Effect.sleep` that runs inside a live fiber that the host awaits does. Where the old timer was `unref`'d, use `Effect.callback` with `timer.unref?.()` as `boundedSleep` does, or keep the timer.
- **Interruption is not a rejection with a code.** `runEffect` (`src/effect/runEffect.ts`) throws `new Error("Effect failed")` for a squash that is neither an `Error` nor a string. A package that wants `{ code: "aborted" }` maps the interrupt itself at the edge.

## Survey

`rg "setTimeout|setInterval|Promise\.race|AbortSignal\.timeout|sleepAbortable" src` finds about 120 call sites in about 80 files. They fall into these groups. The package list below takes the first five, and the "Not converted" section takes the rest.

| Group | Sites |
| --- | --- |
| Abortable sleep and elapsed-time wait loop | `src/runread/waitRun.ts` (`sleepAbortable`, 250 ms poll, 2 s progress, 60 s default, 240 s cap). `src/runread/waitingGates.ts` has no timing; it is a snapshot reader and stays as it is |
| CLI polling over HTTP | `src/cli/hostClient.ts` (`pollRunUntilTerminal`, 500 ms, a local `sleep`), `src/cli/runCommand.ts` (`sleep`), `src/cli/evalCommand.ts` (poll raced against a wake promise), `src/cli/updateCommand.ts`, `src/update/apply.ts` (injected `sleep`) |
| Interval trigger sources | `src/runtime/scheduleSource.ts`, `src/runtime/githubPollSource.ts`, `src/agents/scheduleSource.ts`, the interval helper in `src/server/bootstrap.ts` |
| Channel timeouts and backoff | `src/preflight/channelChecks.ts` (retry `[500, 1500]`, 8 s attempt), `src/channels/health.ts` (jittered exponential), `src/channels/providers/kit.ts` (`withSendTimeout`), `src/channels/service.ts` (`AbortSignal.timeout(10000)`) |
| Telemetry | `src/telemetry/emitter.ts` (`sendBatch` race, flush and heartbeat intervals, `boundedSleep`) |
| Eval timeouts | `src/evals/manager.ts` `awaitFinished`, `src/evals/runner/stageCaseRunner.ts`, `agentCaseRunner.ts`, `internalAgentCaseRunner.ts`, `src/evals/triage/jevClassifier.ts` (`defaultSleep` and `backoffBaseMs`), `src/evals/engine/FakeEngine.ts` |
| Runtime and host waiters | `src/runtime/runManager.ts` (`waitForPromise`, `raceRetryRootTimeout`, 25 ms spins), `src/hosted/runtime.ts` (15 ms `stopped` poll, `settle` grace race), `src/server/shutdown.ts` (`waitUntil` races), `src/server/ensureGlobalService.ts`, `src/server/hostLock.ts` |
| Lock polls and deadlines on git and browser | `src/git/cache.ts` (`sleep`), `src/browser/stageProfileLock.ts`, `src/browser/anchor.ts`, `src/browser/browserTeardown.ts`, `src/browser/containerBrowserHost.ts` (local `sleep` beside the `Effect.sleep` loop), `src/browser/loginCheck.ts` |
| Email watchers | `src/email/events.ts` (reconnect backoff), `src/email/adapter.ts` (connection timeout and cancel race), `src/email/triggers.ts`, `src/runtime/emailSource.ts` (reconnect timer), `src/email/host.ts` |
| `AbortSignal.timeout` on `fetch` | `src/identity/*`, `src/models/catalog.ts`, `src/update/*`, `src/config/mcpOAuth.ts`, `src/agents/otlpSink.ts`, `src/telemetry/posthogSink.ts`, `src/cli/hostClient.ts`, `src/browser/containerBrowserEndpoint.ts`, `src/runtime/stageMcpHost.ts` |
| Process, worker, and session timers | `src/runtime/stageProcessLauncher.ts`, `completionCheckRunner.ts`, `src/evals/engine/promptfoo/PromptfooEngine.ts` (kill escalation), `src/functions/*`, `src/runtime/stageWorkerProtocol.ts`, `src/memory/worker.ts`, `src/artifacts/sessionPublish.ts`, `src/agent/piAdapter.ts`, `claudeAdapter.ts`, `piIsolatedMcp*.ts`, `src/agents/runtime/piRuntime.ts` |
| Waiter registries keyed by id | `src/runtime/runRetryCoordinator.ts` `waitForRoot`, `src/agents/approvalBroker.ts`, `src/runtime/pipelineScheduler.ts` (25 ms race) |

## Rules for this wave

- **Public signatures stay.** Every converted function keeps its `Promise`, callback, or sync signature. Exports such as `sleepAbortable`, `waitRun`, `pollRunUntilTerminal`, `awaitFinished`, `withSendTimeout`, `shutdownHostTelemetry`, and the `TriggerSourcePort` `start` and `stop` pair keep their names and result shapes.
- **Timing is part of the contract.** Poll intervals, clamps, timeouts, grace windows, and "who wins a tie" stay as constants and as code order. Each package lists the numbers it keeps. A test that pins a number moves to `TestClock` and asserts the same number.
- **Error codes and exit codes stay.** `aborted` and `timeout` results, `EMAIL_TIMEOUT`, `CHANNEL_TIMEOUT`, `CHANNEL_SEND_OUTCOME_UNKNOWN`, `RetryRootWaitTimeoutError`, the `sf run` exit codes `0`, `1`, `2`, and the host table in [CI](ci.md) do not change. A `Cause.TimeoutError` never reaches a caller. The edge maps it to the code the old timer produced.
- **A wait stays abortable.** Where a function took an `AbortSignal` or an `aborted` flag, the signal reaches the sleep (`runPromise(…, { signal })` or an `Effect.callback` that reads `signal`) and a signal that is already aborted ends the wait before any I/O, as `waitRun` does at the top of its loop. No new wait is unabortable.
- **No new retry.** `Effect.retry` appears only where a loop already retried. Adding one to a path that did not retry is a behavior change and its own PR.
- **Channel sends never retry on an unknown outcome.** `CHANNEL_SEND_OUTCOME_UNKNOWN` is not a retryable failure under any `Schedule`, `while`, or `until`. `withSendTimeout` still fails with that code on expiry and the abandoned send is not resent. Only `retryable: true` health checks retry, as `channelChecks.ts` does today.
- **Telemetry stays drop-on-failure.** A send has one attempt and a 3 s timeout (`TELEMETRY_SEND_TIMEOUT_MS`), has no retry and no disk buffer, and drops the batch on failure. Shutdown flush stays bounded by `TELEMETRY_SHUTDOWN_TIMEOUT_MS`, after stage drain, and cannot change an exit code. Consent is still checked at enqueue and at flush. No `Schedule.recurs`, no `Effect.retry` in `src/telemetry/`.
- **Defects are not time failures.** A throw inside a poll tick is logged and the next tick still runs, as it is today. Do not let `Effect.retry` or `Effect.repeat` swallow a defect, and do not let a defect stop a poller.
- **Tests stay hermetic and fast.** No test calls the network or sleeps on the wall clock for more than a few milliseconds. Time tests use `TestClock.layer()`, fork the fiber, then `TestClock.adjust`. Where a class takes an injected `now`, `sleep`, or `random`, the injection stays.
- **Timer lifetime.** Where the old code called `unref()`, the new code keeps the process free to exit. Where the old code cleared a timer in `finally`, the new code releases it on interruption.
- **No module-level state.** A shared helper is a function that returns an Effect. It does not hold a timer, a clock, or a runtime at import time.

## Packages

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | X1 | A small time module under `src/effect/` (`time.ts`) with the helpers the other packages share, and its test. Helpers: an abortable sleep that fails with the existing `aborted` shape, a deadline that maps `Cause.TimeoutError` to a caller-supplied value, and a test layer. No call site changes | Wave 23 is in |
| 2 | X2 | `src/runread/waitRun.ts` (`sleepAbortable`, the `waitRun` loop) and `src/cli/hostClient.ts` `pollRunUntilTerminal`, `src/cli/runCommand.ts`, `src/cli/evalCommand.ts` poll, `src/cli/updateCommand.ts`, `src/update/apply.ts` sleeps. One file per PR | X1 |
| 3 | X3 | Interval trigger sources: `src/runtime/scheduleSource.ts`, `src/runtime/githubPollSource.ts`, `src/agents/scheduleSource.ts`, and the interval helper in `src/server/bootstrap.ts`. One file per PR | X2 |
| 4 | X4 | Channel timing: `src/preflight/channelChecks.ts`, `src/channels/health.ts`, `src/channels/providers/kit.ts` `withSendTimeout`, `src/channels/service.ts` check deadline. One file per PR | X3 |
| 5 | X5 | `src/telemetry/emitter.ts` send timeout and the shared `boundedSleep` only | X4 |
| 6 | X6 | Eval timeouts: `src/evals/manager.ts` `awaitFinished`, `src/evals/runner/stageCaseRunner.ts`, `agentCaseRunner.ts`, `internalAgentCaseRunner.ts`, `src/evals/triage/jevClassifier.ts`, and the sleeps in `FakeEngine.ts` and `FakeAgentBackend.ts`. One file per PR | X5 |
| 7 | X7 | Runtime and host waiters: `src/runtime/runManager.ts` (`waitForPromise` and the 25 ms spins), `src/hosted/runtime.ts` (`stopped` poll and `settle`), `src/server/shutdown.ts` (`waitUntil` races), `src/server/ensureGlobalService.ts` and `src/server/hostLock.ts` probe deadlines. One file per PR | X6 |
| 8 | X8 | Lock polls and deadlines on git and browser: `src/git/cache.ts`, `src/browser/stageProfileLock.ts`, `src/browser/anchor.ts`, `src/browser/browserTeardown.ts`, `src/browser/containerBrowserHost.ts` (drop its local `sleep`), `src/browser/loginCheck.ts`. One file per PR | X7 |
| 9 | X9 | Email timing: `src/email/events.ts` reconnect backoff, `src/email/adapter.ts` connection timeout, `src/email/triggers.ts`, `src/runtime/emailSource.ts` reconnect timer. One file per PR | X8 |

### Per-package notes

These add to the shared change. They name the numbers and the traps a worker would otherwise find late.

- **X1.** The abortable sleep rejects with `Object.assign(new Error("aborted"), { code: "aborted" })`, the shape `sleepAbortable` rejects with today. Callers catch any rejection, so the shape is only a courtesy; keep it. Do not add `Schedule` re-exports. Test: abort mid-sleep, abort before the call, expiry, all on `TestClock`.
- **X2.** Keep `POLL_INTERVAL_MS` 250, `PROGRESS_EVERY_MS` 2000, `DEFAULT_TIMEOUT_MS` 60000, `MAX_TIMEOUT_MS` 240000, the `clampTimeoutMs` 400 for out-of-range values, and the final `sleepMs = min(POLL_INTERVAL_MS, remaining)`. The loop is elapsed-time based on `Date.now()`, not a count of polls. Keep that, or inject the clock the same way. The loop checks `signal.aborted` before each read and returns `{ ok: false, error: "wait aborted", code: "aborted" }`. A wake seen before any sleep reports `already`. `sleepAbortable` stays exported with its Promise signature. `onProgress` throwing, or rejecting, stays swallowed. `pollRunUntilTerminal` keeps 500 ms and keeps swallowing `onUpdate` throws. `sf run` exit codes `0`, `1`, `2` stay.
- **X3.** The old shape is `setInterval(...).unref()` plus a single-flight `inFlight` flag, and `intervalMs <= 0` means never start. `Schedule.fixed` runs again straight after an overrun, so the PR either keeps the skip (a flag checked at the top of the tick) or states that it chose `spaced` and why no test changes. `start` and `stop` stay async and `stop` must be safe before `start` and twice. A tick error is logged through `logError` with the same message text and the poller keeps going. `tick(onFire)` stays public and unchanged, because tests call it directly. The fiber is owned by the source (`forkScoped` or an interrupt in `stop`). It is never `forkDetach`ed.
- **X4.** `retryDelaysMs` entries are the waits, one per retry. `[500, 1500]` is up to three attempts. Per-attempt timeout stays 8000 ms and produces `failed("CHANNEL_TIMEOUT", true)`. Retry only while `result.error?.retryable === true`. A non-retryable code returns at once. `channels/health.ts` keeps its backoff formula: `intervalMs × min(2^failures, maxBackoffFactor)`, scaled by `1 + (random*2 − 1) × jitter`, with the injected `random`. Do not swap it for `Schedule.jittered`. `withSendTimeout(ms, connectionId, work)` rejects with `ChannelError("CHANNEL_SEND_OUTCOME_UNKNOWN", false, { connectionId })` on expiry and never retries. It runs inside `providerAwait`, and that stays. The send is not interrupted by the timeout (the provider call has no signal); do not claim otherwise. A provider check still receives an `AbortSignal` and the 10 s deadline in `channels/service.ts` still aborts it.
- **X5.** Only `sendBatch`'s `Promise.race` against a `sendTimeoutMs` timer, and `boundedSleep`. `sink.send` still receives the controller signal, an aborted signal still drops the batch, and `controller.abort()` still runs in `finally`. The send promise's rejection stays swallowed so a late failure is never an unhandled rejection. The flush interval and the heartbeat interval stay `setInterval(...).unref()`. They are called from sync `emit` and `arm`, and `unref` matters at exit. Shutdown order stays: stage drain, then flush bounded by `TELEMETRY_SHUTDOWN_TIMEOUT_MS`, then uninstall.
- **X6.** `awaitFinished(evalRunId, timeoutMs)` clamps with `Math.max(0, timeoutMs)`, returns `{ finished: true, run }` when the live run finishes first, and otherwise reads the store and reports `finished` from the stored status. A timeout is not an error. Keep that. Per-turn and wall timers in the case runners decide `timeout` verdicts in eval results and are part of fingerprinted behavior. Keep their values, order, and the stuck-grace logic. `jevClassifier` keeps its injected `sleep` and `backoffBaseMs`; tests inject a fake and never wait. The triage cost rule and Jev model pin do not move.
- **X7.** `waitForPromise` rejects with the exact message `Timed out waiting for run to settle after force cancel`. The 25 ms spins and the 15 ms `stopped` poll are polling a flag. Convert them only if the PR can show the same wake-up order in the existing tests. `HOSTED_CANCEL_GRACE_MS` and the `cancelled` result with `reason: "hosted run cancelled"` stay (hosted parity tests with the CLI and MCP). In `shutdown.ts`, `checkpointDeadline`, the extra 100 ms wait after `closeAllConnections`, and the escalation exit code stay, and the test that encodes today's shutdown order moves with the code. The probes in `ensureGlobalService.ts` and `hostLock.ts` use a 1500 ms abort; keep it and keep treating a timeout as "not reachable".
- **X8.** The lock polls (`LOCK_POLL_MS`, `POLL_MS`, `pollMs`) are file-lock waits whose acquire logic stays in the allowlisted adapter. Only the sleep between tries changes. Lock stale and timeout rules in `src/git/cache.ts`, `stageProfileLock.ts`, and `anchor.ts` stay. `browserTeardown.ts` bounds a hook with `beforeTeardownWaitMs`; the hook's failure stays swallowed and teardown still runs. `containerBrowserHost.ts` already uses `Effect.sleep`; the PR only removes the local `sleep` helper. The browser stage env stays byte-identical and the socket leak guard stays green.
- **X9.** `email/events.ts` backoff is `min(reconnectMaxDelayMs, 1000 × 2^min(attempts, 22))`, then `floor(ceiling × (0.5 + random × 0.5))` with the injected `random`. `Schedule.jittered` is 0.8 to 1.2 and is not a substitute; keep the formula (a plain function, or `Schedule.modifyDelay`). `EMAIL_AUTH_FAILED` and `EMAIL_TOKEN_EXPIRED` never retry, and `retryAt` is still persisted into health. Timers stay `unref`'d. `EMAIL_TIMEOUT` stays retryable and the IMAP connection is still closed on expiry. A cancelled watcher never schedules a retry. IMAP failures keep their existing codes.

### Shared change

**Owns.** The named files. One file per PR where the table says so.

**Change.** A hand-rolled wait becomes an Effect that uses the names in the table above: `Effect.sleep`, `Effect.timeout` or `Effect.timeoutOption`, `Effect.retry` or `Effect.repeat` with a `Schedule`, `Effect.race` or `Effect.raceFirst`, and `Effect.callback` where a timer must be `unref`'d. The old function becomes the one-line runner (`runEffect`, or `Effect.runPromise(effect, { signal })` where the function takes a signal). Constants, clamps, and tie-breaking stay. Timeout and abort results map at the edge to the code or shape the old code produced. Where the old timer was an `unref`'d interval inside a sync method, the timer may stay and only the body of the tick moves.

**Leave.** The "Not converted" list below. `ui/`. `src/runstore/sqlite/`. Telemetry registry, consent, relay, and `posthogSink.ts`. Compaction. Eval numbers (`stats.ts`, `scoring.ts`, `compare.ts`). Pi and Claude session mechanics in `piAdapter.ts` and `claudeAdapter.ts`. `AbortSignal.timeout` passed to `fetch`. The four modules the console typechecks.

**Verify.** The existing tests for the touched directory, moved to `TestClock` where they waited on real time. For X2, `tests/mcp.waitRun.test.ts`, `tests/cli.hostClient.test.ts`, and `tests/cli.run.waiting.test.ts`. For X3, the trigger source tests that drive `tick` and the interval. For X4, `tests/channels.health.test.ts`, `tests/preflight.channels.test.ts`, and `tests/mcp.preflight.channels.test.ts`, plus the send-timeout test asserting `CHANNEL_SEND_OUTCOME_UNKNOWN` is not retried. For X5, `tests/telemetry.*.test.ts` and `tests/server.telemetry.test.ts`, including the shutdown-order test. For X6, `tests/evals.*.test.ts`. For X7, `tests/hosted.runtime.test.ts` and `tests/server.shutdown.test.ts`. For X8, the browser tests and `tests/globalSetup.socketLeakGuard.ts`. For X9, `tests/email.*.test.ts`. `npm run typecheck`. `tests/architecture.boundaries.test.ts`, `tests/architecture.processEnv.test.ts`, and `tests/architecture.moduleState.test.ts`.

**Done.** Behavior tests for that ownership pass with the same expected numbers and codes. The abort case still ends the wait without another poll. A timeout test asserts the same code or result as before. No new allowlist row, no new `process.env` access, no module-level timer or runtime, and no new test that waits on the wall clock.

## Not converted

These keep their timers. A package that needs to change one is scoped wrong.

| Site | Reason |
| --- | --- |
| `src/runtime/runRetryCoordinator.ts` (`retryStage`, `retryRun`, `retryRoots`, `waitForRoot`) and `raceRetryRootTimeout` in `runManager.ts` | "Retry" here is a domain operation: a user asks to rerun a stage, and the coordinator makes a new attempt and tracks active roots. It is not a time retry and `Effect.retry` has no equivalent. `waitForRoot` also parks waiters in a per-key list that a terminal event resolves and that the timer must remove itself from. A `Schedule` cannot be told to do that, and the `retry_in_progress`, `run_not_retryable`, and `RetryRootWaitTimeoutError` codes are public |
| Stage and verify recovery (`on_verify_fail`, feedback loops, `src/runtime/feedback*.ts`, clone chain) | Pipeline semantics from YAML that create new attempts and history. They are not time-based and Phase 4 of [effect-migration.md](effect-migration.md) already says retries create attempts, not rewrite history |
| `src/runtime/stageProcessLauncher.ts`, `completionCheckRunner.ts`, `src/evals/engine/promptfoo/PromptfooEngine.ts`, `src/functions/executor.ts`, `child.ts`, `workerIpc.ts`, `src/server/sandboxShell.ts` kill and escalation timers | They signal and kill child processes (`SIGTERM`, then `SIGKILL`). The ordering is the safety property, and the files are the allowlisted `child_process` adapters. Interruption must reach the child, and a timer in the adapter is the one that does it. Function timeouts are a public `FunctionError` contract. `sandboxShell.ts` holds a browser script in a string |
| `src/runtime/stageWorkerProtocol.ts`, `src/memory/worker.ts`, `src/channels/host.ts`, `src/email/host.ts`, `src/artifacts/sessionPublish.ts` worker `disconnected` timers | The worker protocol and its disconnect deadlines are fixed by the stage worker contract in `AGENTS.md` and the worker flags. They are not poll or retry loops |
| `src/agent/piAdapter.ts`, `claudeAdapter.ts`, `piIsolatedMcp.ts`, `piIsolatedMcpProbe.ts`, `src/agents/runtime/piRuntime.ts` idle, stall, and status timers | Session mechanics of the agent backend. Wave 23 and `remaining.md` leave them alone. The stall timers decide `LEAKED_TOOL_CALL_ERROR` and idle behavior |
| `src/runtime/pipelineScheduler.ts` 25 ms race, `src/engine/engineLoop.ts` `Promise.race` over in-flight stages | The race is over a set of stage promises, with the timer as a tick. The in-flight set stays until Phase 4's runtime path has shipped. `engineLoop` races work, not time, and is not the default engine |
| `AbortSignal.timeout(...)` and `AbortSignal.any([...])` passed to `fetch` (identity, `models/catalog.ts`, update, `mcpOAuth.ts`, `otlpSink.ts`, `posthogSink.ts`, `containerBrowserEndpoint.ts`, `stageMcpHost.ts`) | `fetch` aborts through the signal and that is the correct primitive. Wrapping it in `Effect.timeout` would add a second deadline and change the error that surfaces. `posthogSink.ts` is excluded by `remaining.md` |
| `src/agents/approvalBroker.ts` timer re-arm, `src/runtime/stageStreamLog.ts` and `src/agent/activityObserver.ts` debounce timers, `src/browser/liveViewSessions.ts`, `agentBrowserLiveViewRelay.ts`, `src/server/liveViewRoutes.ts`, `src/agents/communications/*`, `src/agents/webChat/publicChat.ts`, `src/a2a/server.ts` sweeps and `req.setTimeout`, `src/update/updateService.ts` schedule timer, `src/browser/profileLoginFlow.ts` TTL | Timers that are keyed by id, debounced, or owned by a Node socket or request. Each is cancelled from several places and has no loop shape. `approvalBroker.ts` re-arms because `setTimeout` caps near 24.8 days. A `Schedule` would not remove that, and a lost wake-up is an approval that never expires |
| Flush and heartbeat intervals in `src/telemetry/emitter.ts` | Called from sync `emit` and `arm`, and `unref`'d so telemetry never holds the process open. Moving them adds a fiber to a module that must stay silent and drop on failure |
| `src/runtime/emailSource.ts` and `src/email/triggers.ts` timers that wrap an open IMAP connection | They are part of the connection's lifecycle. Only the backoff and timeout in X9 move |
| `src/evals/engine/promptfoo/guard.ts` | Names `setTimeout` as a socket method it stubs. It is not a timer |
| `src/cli/browserCommand.ts` injected `sleep`, `src/evals/triage/jevClassifier.ts` injected `sleep` | They are already injected for tests. X6 keeps the injection |

## After X9

Stop. Re-read [effect-migration-remaining.md](effect-migration-remaining.md) and run `rg "setTimeout|setInterval|Promise\.race|sleepAbortable" src`. Every remaining hit should be a row in "Not converted" or a timer that is part of a Node socket, child, or worker. A hit that is neither needs a wave 25 document. Do not start implementation from this file's packages until the remaining list says wave 24 is written.
