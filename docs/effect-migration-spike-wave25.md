---
layout: default
title: Effect migration spike, wave 25
---

# Effect migration spike, wave 25

Effect-based testing: `TestClock` and `@effect/vitest`. Wave 25 changes tests and test helpers only. It does not add a new I/O module. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Wave 25 starts after the wave 24 packages named below are implemented. A test moves to `TestClock` only when the code under test sleeps, polls or schedules through Effect time (`Effect.sleep`, `Schedule`, `Clock`). Until then it keeps `vi.useFakeTimers()`. No wave 24 document is in the repository yet; the dependency column names the code that wave 24 must move. If wave 24 leaves one of those files on `setTimeout`, the matching package parks.

Architecture allowlists, `process.env`, and module-state rules still apply. Do not put Effect in `ui/`. Do not change `tests/architecture.*.test.ts`, `tests/architecture/boundaries.allowlist.json`, or `tests/globalSetup.socketLeakGuard.ts`. Do not edit anything under `src/`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave25.md.
Do that package only.
```

## Findings

- **`@effect/vitest` exists for 4.2.0.** `npm view @effect/vitest versions` lists `4.2.0`, and `latest` is `4.2.0`. Its peers are `effect ^4.2.0` and `vitest >=5.0.0 <6.0.0`. Every 4.x release has the same `vitest` range. The repository root and `ui/` pin `vitest ^4.1.10` (4.1.11 installed). `@effect/vitest` is therefore not installable without a vitest 5 upgrade of both workspaces. That upgrade is outside this wave.
- **`TestClock` ships in `effect` 4.2.0.** It is `effect/testing` (`TestClock`, `TestConsole`, `TestSchema`, `TestTerminal`), exported from `node_modules/effect/dist/testing/`. It needs no extra package. Use `TestClock.layer()` and `TestClock.adjust` / `TestClock.setTime`. Fork the effect under test first, then adjust. Fibers must run under `TestClock.layer`; a clock built by hand with `make` does not order sleeps registered after several scheduler hops.
- **Interaction with Vitest.** `TestClock` replaces only the Effect `Clock` service. It does not touch `setTimeout`, `setInterval`, `Date.now` or `new Date()`. Code that reads `Date.now()` (for example `src/runread/waitRun.ts` and `src/telemetry/emitter.ts`) does not see a `TestClock` adjustment. Wave 24 moves such reads to `Clock.currentTimeMillis`, or the test keeps `vi.setSystemTime`. Vitest fake timers and `TestClock` must not be mixed in one test. The Vitest config (`globalSetup` socket guard, `setupFiles`, `testTimeout` 30s) stays as is.
- **Without `@effect/vitest`**, a small helper in `tests/helpers/` runs an effect with `Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))` inside a normal `it`. Scope cleanup uses `Effect.scoped`. That covers every use below.
- **Fake-timer survey.** 15 test files under `tests/` call `vi.useFakeTimers`. Three more are under `ui/src/` and are out of scope. The 15 split by the code under test, below.
- **`tests/helpers/waitFor.ts`** polls with a real `setTimeout` and `Date.now`, 20ms interval, 8s default. 83 test files import `waitFor`, and 135 files call `setTimeout` directly (mostly real sleeps while a child, socket or SQLite write finishes). Those wait on real I/O and stay real time. `TestClock` cannot advance real I/O.

| Test file | Code under test | Moves when | Wave 25 |
| --- | --- | --- | --- |
| `telemetry.pipeline`, `telemetry.featureUsage` | telemetry emitter flush and heartbeat | emitter flush loop uses Effect time (wave 24) | Y4 |
| `email.triggers`, `email.recovery`, `email.events` | email trigger source and recovery backoff | email, github poll and schedule sources use `Schedule`/`Effect.sleep` (wave 24) | Y5 |
| `agents.runtime`, `agents.runtimeRelease`, `agent.activity`, `channels.health` | agent runtime timers, activity debounce, channel health loop | those timers use Effect time (wave 24) | Y6 |
| `functions.hostQueue`, `identity.contracts`, `server.consoleLogin`, `server.sandbox`, `runtime.stageWorker`, `runstore.evals` | host timeout, token expiry by `Date`, process kill timer, store timestamps | not planned | stay on `vi` |

## Packages

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | Y1 | Dev dependency decision. Add `@effect/vitest@4.2.0` to `devDependencies` only together with a `vitest` 5 upgrade for the root and `ui/`, `package-lock.json` regenerated, and the reason in the PR. If the vitest upgrade is not approved, add nothing and record the decision in this file | Wave 24 is in |
| 2 | Y2 | `tests/helpers/effectTest.ts` (name chosen by the worker): `runWithTestClock(effect)` over `effect/testing`, and a `waitForEffect` that polls with `Effect.sleep` and a `TestClock.adjust` loop. Its own conformance test. `tests/helpers/waitFor.ts` is unchanged | Y1 |
| 3 | Y3 | Direct tests for wave 24 time code: `waitRun` timeout and poll interval, `waitingGates`, github poll and schedule sources, telemetry emitter flush. New cases only; no existing test is edited. One source file per PR | Y2 and the matching wave 24 file |
| 4 | Y4 | `tests/telemetry.pipeline.test.ts` and `tests/telemetry.featureUsage.test.ts` | Y3 for the emitter |
| 5 | Y5 | `tests/email.triggers.test.ts`, `tests/email.recovery.test.ts` and `tests/email.events.test.ts`. One file per PR. Parts that fake only `Date` stay on `vi.setSystemTime` | Y3 for the email, github and schedule sources |
| 6 | Y6 | `tests/agents.runtime.test.ts`, `tests/agents.runtimeRelease.test.ts`, `tests/agent.activity.test.ts` and `tests/channels.health.test.ts`. One file per PR. A file whose code is still `setTimeout` parks | Y2 and wave 24 for those timers |
| 7 | Y7 | Close-out: `ui/` unchanged, list of files left on `vi.useFakeTimers` and why, `docs/effect-migration-remaining.md` updated for wave 25 | Y4, Y5 and Y6 finished or parked |

### Shared change

**Owns.** The named helper or test files.

**Change.** Replace `vi.useFakeTimers` plus `advanceTimersByTime` with a forked effect, `TestClock.adjust` and the same assertions. Keep every `expect` at the same value and the same step boundary (for example the "one millisecond before" and "at" checks stay). A moved test that does not pass the same assertions is reverted, not loosened. The first call adds `@effect/vitest` only if Y1 did. Dev-dependency changes include the `package-lock.json` update and a note in the PR.

**Leave.** `vi.useFakeTimers` wherever the code under test is still Promise or timer based, including every file in the "stay on `vi`" row. Real-time `waitFor` and sleeps that wait on child processes, sockets or SQLite. `tests/architecture.*.test.ts`, `tests/architecture/boundaries.allowlist.json`, `tests/globalSetup.socketLeakGuard.ts`. `vitest.config.ts` settings. `src/`, `ui/`. Test fixtures under `tests/fixtures/`.

**Verify.** The edited test files, `npm test`, `npm run typecheck`, and `npm run ui:test` if Y1 changed `vitest`. No test calls a real model or the network; the telemetry network guard and `FakeEngine` stay in use. Run the architecture tests and confirm no leaked socket directory.

**Done.** Each moved file passes with the same assertions and no `useFakeTimers`. Any file that could not move is listed in Y7 with the source that still uses `setTimeout`. If Y1 added a dependency, `package-lock.json` is updated and the PR says why.

## Outcome

Wave 25 ran after wave 24 and wave 28 were in. The table above was written before wave 24 and assumed more timers moved than did; this section is what happened.

### Y1 decision

Not approved: no `@effect/vitest` and no `vitest` 5 upgrade. `package.json` and `package-lock.json` are unchanged. `@effect/vitest@4.2.0` peers on `vitest >=5.0.0 <6.0.0`, the root and `ui/` stay on `vitest ^4.1.10`, and an upgrade of both workspaces is outside this wave. Tests use `effect/testing` `TestClock` directly through `tests/helpers/effectTest.ts`.

### What can run on `TestClock`

`TestClock` replaces the Effect `Clock` only, and only for an effect the test itself runs. Wave 24 put the sleeps inside Promise-returning functions that run their own effect on the default clock (`runEffect`, `Effect.runPromiseExit`), so the test has no way to provide a clock to them. Two shapes are reachable: an exported effect (`checkStageChannelsEffect`) and a helper in `src/effect/time.ts`. `unrefSleep` is a plain `setTimeout` inside `Effect.callback`, so `TestClock` does not advance it either.

| Package | Status | Reason |
| --- | --- | --- |
| Y1 | done | Decision above |
| Y2 | done | `tests/helpers/effectTest.ts` (`runWithTestClock`, `waitForEffect`), `tests/effect.testHelpers.test.ts`; `waitFor.ts` unchanged |
| Y3 | partial | `tests/preflight.channelChecks.testClock.test.ts` (500 ms and 1500 ms retry waits, 8000 ms attempt deadline, no wait on a non-retryable failure). Parked: `waitRun` (own runtime, timeouts measured with `Date.now()`), `waitingGates` (no time), github poll and schedule sources (wave 24 X3 parked), telemetry emitter (flush and heartbeat are `setInterval`, deadlines are `unrefSleep`) |
| Y4 | parked | Emitter flush and heartbeat are `setInterval`; the send and shutdown deadlines are `unrefSleep` over `setTimeout` |
| Y5 | parked | `email/events.ts` reconnect backoff, `email/triggers.ts` and `runtime/emailSource.ts` are `setTimeout` (wave 24 X9). The `email/adapter.ts` `Effect.sleep` deadline is not exercised by these three files |
| Y6 | parked | `agents/runtime/piRuntime.ts` idle and stall timers, `agent/activityObserver.ts` tool-progress timer and `channels/health.ts` schedule are `setTimeout` |
| Y7 | done | Close-out in [effect-migration-remaining.md](effect-migration-remaining.md#wave-25-implemented-with-parked-spots) |
