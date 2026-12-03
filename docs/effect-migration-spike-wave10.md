---
layout: default
title: Effect migration spike, wave 10
---

# Effect migration spike, wave 10

This is the work order after [wave 9](effect-migration-spike-wave9.md). H1 through H4 are in. The rules are still [Effect migration (contributors)](effect-migration.md).

`RunStoreService.updateRunStatus` already exists. These packages switch the remaining direct `store.updateRunStatus` calls onto it. They do not add a second method and they do not change a status string.

One package is one change, handed to one worker. A package does not start until every id in its **After** line is on the branch it starts from.

## How to hand a package off

Paste this, with the id filled in:

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave10.md.
Do that package only. Do not start the next id.
Keep the status strings and the catch behavior listed in the package.
When you are done, run the verify commands in the package and report what stayed the same.
```

## Already on the service

`updateRunStatus(runId, status)` is on `RunStoreService` in `src/runstore/runStoreEffect.ts`. `writeTerminalRunStatus` and the swallowed fail mark in `executeStages` already call it through `runEffect` and `runStoreFromInstance`.

The pattern for every package here is the same:

```ts
await runEffect(
  Effect.gen(function* () {
    const runStore = yield* RunStoreService;
    yield* runStore.updateRunStatus(runId, status);
  }).pipe(Effect.provide(runStoreFromInstance(store))),
);
```

Use the store variable that call already has. `runEffect` is `src/effect/runEffect.ts`.

## What this spike does not take

- `src/runstore/sqlite/` and the `RunStore` interface. The method stays `Promise<void>`.
- `src/index.ts` export types, CLI JSON, exit codes, and `ui/`.
- Any status string other than the one already at that call.
- `readRunMeta`, `appendStageEvent`, `setCancelReason`, or manifest finalise, except where a package says the existing `.catch` around them stays.

## Order

| Order | Package | File | Starts when |
| --- | --- | --- | --- |
| 1 | I1 | `pipelineScheduler.ts` | Now. Wave 9 is in. |
| 2 | I2 | `runManager.ts` | I1 is in. |
| 3 | I3 | `stageRecovery.ts`, `runRetryCoordinator.ts` | I2 is in. |
| 4 | I4 | `resumeTimedOut.ts`, `resumeReconstruct.ts`, `feedbackLoopDecision.ts` | I3 is in. |
| 5 | I5 | `runChangeBus.ts` | I4 is in. |
| 6 | I6 | `hosted/runtime.ts` | I5 is in. |

Serial. I2 is one file with several behaviors. I5 is last among the runtime writers because a successful write also emits. I6 is the public hosted runtime.

---

### I1 — Scheduler marks the run running

**After.** Wave 9.

**Owns.** The one call in `src/runtime/pipelineScheduler.ts` near the start of scheduled execution: `prepared.store.updateRunStatus(prepared.run.runId, "running")`. Not `writeTerminalRunStatus`.

**Change.** That call uses `runEffect` and `runStoreFromInstance(prepared.store)`. The status stays `"running"`. A rejection still rejects the caller. There is no new `.catch`.

**Leave.** `writeTerminalRunStatus`. The routing-failure return just above this call.

**Verify.** `npx vitest run tests/runtime.pipeline.test.ts tests/runtime.skipGates.test.ts`. `npm run typecheck`.

**Done.** A run that reaches the scheduler still becomes `running`. A routing failure just above this line still returns `{ ok: false, outcome: "failed" }` without that write.

---

### I2 — Run manager status writes

**After.** I1.

**Owns.** Every remaining `this.options.store.updateRunStatus` and `store.updateRunStatus` in `src/runtime/runManager.ts`. There are five. Do not reformat the file. Change only those calls.

**Change.** Each call uses `runEffect` and `runStoreFromInstance` of the store that call already uses. The status argument stays the variable or literal already there. The surrounding control flow stays:

| Approx. line | Status | Surrounding behavior that stays |
| --- | --- | --- |
| rollback of a bumped run | `state.priorRunStatus` | Inside `try` / `catch` that ignores secondary failures |
| cancel | `"cancelled"` | Then `notifyGateClosed`, `setCancelReason`, and manifest finalise. A succeeded or failed run still returns 409 before this write |
| repair after verify failure | `"running"` | Only when `nextRepairAttempt !== undefined` |
| resume failure | `"failed"` | Still inside the `try` that also appends the failed stage event |
| quarantine | `"failed"` | Still inside `try` / `catch` that ignores secondary failures |

**Leave.** `appendStageEvent` in this file. `runChangeBus.ts`.

**Verify.** `npx vitest run tests/runtime.cancelRun.test.ts tests/runtime.pipeline.test.ts tests/runtime.skipGates.test.ts`. `npm run typecheck`.

**Done.** Cancel of a terminal run is still rejected. Cancel of a live run still stores `cancelled`. A secondary failure in rollback and quarantine is still ignored.

---

### I3 — Recovery and retry

**After.** I2.

**Owns.** `store.updateRunStatus` in `src/runtime/stageRecovery.ts` (`syncRunStatusFromStages`) and in `src/runtime/runRetryCoordinator.ts` (the resume that sets `"running"` and `bumpedRunning = true`).

**Change.** Both calls use `runEffect` and `runStoreFromInstance(store)`. In `syncRunStatusFromStages`, the early returns stay: a succeeded run whose derived status is not `"running"` returns before the write, and equal statuses do not write. `derived` is still the status argument. Manifest finalise and disk refresh stay `.catch(() => undefined)` after a terminal derived status. In the retry coordinator, `bumpedRunning = true` stays after the write, and a thrown write still fails that `try`.

**Leave.** `deriveStatusFromStages`. The rest of the retry coordinator.

**Verify.** `npx vitest run tests/runtime.pipeline.test.ts tests/runtime.cancelRun.test.ts`. Search `tests` for `syncRunStatusFromStages` or retry-run status and run that file if it exists. `npm run typecheck`.

**Done.** Derived status is unchanged. A retry that resumes the run still sets `running` and still records `bumpedRunning`.

---

### I4 — Resume and feedback

**After.** I3.

**Owns.** Every `store.updateRunStatus` in `src/runtime/resumeTimedOut.ts`, `src/runtime/resumeReconstruct.ts`, and `src/runtime/feedbackLoopDecision.ts`.

**Change.** Each call uses `runEffect` and `runStoreFromInstance(store)`. Status strings stay `"failed"` or `"running"` as already written. A write that sits in a `try` / `catch` stays in that `try`. Do not add a swallow where the current code lets the error propagate.

**Leave.** Timeout and reconstruct control flow. The feedback-loop decision that chooses to fail the run.

**Verify.** `npx vitest run tests/runtime.timeoutResume.test.ts tests/runtime.pipeline.test.ts`. Search `tests` for `resumeReconstruct` and `feedbackLoop` and run the closest files. `npm run typecheck`.

**Done.** A timed-out resume still marks `running` or `failed` on the same branches as today. Feedback-loop failure still writes `"failed"`.

---

### I5 — Status bus

**After.** I4.

**Owns.** `updateRunStatus` inside the wrapper in `src/runtime/runChangeBus.ts`.

**Change.** The write uses `runEffect` and `runStoreFromInstance(store)`. `bus.emit({ runId, kind: "status" })` stays after the write, and only if the write resolved. A rejected write still rejects the wrapper and does not emit.

**Leave.** `createRun` and `tryUpdateRunStatus` in this file. Their emits stay as they are.

**Verify.** The run-change bus test. Search `tests` for `runChangeBus` or `kind: "status"`. Run that file, plus `npx vitest run tests/runtime.pipeline.test.ts`. `npm run typecheck`.

**Done.** A successful status write still emits one `status` event. A failed write emits nothing.

---

### I6 — Hosted cancel

**After.** I5.

**Owns.** The two `dependencies.localStore.updateRunStatus(runId, "cancelled")` calls in `src/hosted/runtime.ts`. Both are inside `stop` and already use `.catch(() => undefined)`.

**Change.** Each write uses `runEffect` and `runStoreFromInstance(dependencies.localStore)`. The status stays `"cancelled"`. `.catch(() => undefined)` stays, including the `void` so `stop` does not wait on a new thrown error. `HostedRuntime` and `HostedRuntimeError` stay the types `src/index.ts` exports. Do not edit `src/index.ts`.

**Leave.** The rest of `stop`, including `halt.halted` and `handles.stop()`.

**Verify.** `npx vitest run tests/hosted.runtime.test.ts` or the closest `tests/hosted*.test.ts`. `npm run typecheck`.

**Done.** Hosted cancel still sets `cancelled` and still ignores a store error. The public hosted types are unchanged.

## After I6

Stop. The next spike is the next route module under `src/server/` that is still plain `async`. Memory routes and email routes are already on Effect.
