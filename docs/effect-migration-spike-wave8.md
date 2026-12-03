---
layout: default
title: Effect migration spike, wave 8
---

# Effect migration spike, wave 8

This is the work order after [wave 7](effect-migration-spike-wave7.md). F1 through F5 are in. F6 did not start. The rules are still [Effect migration (contributors)](effect-migration.md).

One package is one change, handed to one worker. A package does not start until every id in its **After** line is on the branch it starts from.

## How to hand a package off

Paste this, with the id filled in:

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave8.md.
Do that package only. Do not start the next id.
Keep the exported signatures and the error codes listed in the package.
When you are done, run the verify commands in the package and report what stayed the same.
```

## Already in place

- `RunStoreService` (`stageflow/RunStore`) has `createRun`, `readRunMeta`, and `getWorkspaceDir`.
- `StagePortService` has synchronous `open` (`Effect.try`) and `close`. `runStage` closes through that layer. `openStageAttempt` opens through it.
- `handle.next` in `runStageYieldLoop` is still a direct `Promise`.
- Browser profile routes and the channel send ledger already go through Effect. `src/server/http.ts` does not.

## What this spike does not take

- `src/index.ts` export types, CLI JSON, exit codes, MCP schemas, YAML, and `ui/`.
- `src/runstore/sqlite/`, `src/agent/piAdapter.ts`, and `src/agent/claudeAdapter.ts`.
- `src/server/http.ts` as a file. A package may edit one route module under `src/server/`.
- `src/runtime/runChangeBus.ts`. It wraps `tryUpdateRunStatus` and emits a status event when the boolean is true. That emit stays put.
- Rewriting `runStageViaOpen`. That waits until `next` is already an Effect.

## Order

| Order | Package | Starts when |
| --- | --- | --- |
| 1 | G1 | Now. Wave 7 is in. |
| 2 | G2 | G1 is in. |
| 3 | G3 | G2 is in. |
| 4 | G4 | G3 is in. |

Serial. Each one changes run status, stage history, or an HTTP body.

---

### G1 — tryUpdateRunStatus

**After.** Wave 7.

**Owns.** `src/runstore/runStoreEffect.ts`. The `options.store.tryUpdateRunStatus(runId, "running", "queued")` call in `src/runtime/pipelineRunner.ts` (the `reuseExistingRun` branch). A test only if a type breaks.

**Change.** Add `tryUpdateRunStatus` to `RunStoreService`. `Effect.tryPromise` over the existing store method, through the same `attempt` helper. The `RunStore` method stays `Promise<boolean>`. The pipeline call uses `runEffect` and `runStoreFromInstance(options.store)`. `false` still means the compare-and-swap lost. The following block still reads current status and still throws `QueuedRunActivationAborted(runId, currentStatus)`. `true` still continues with the same `run` object.

**Leave.** `src/runtime/runChangeBus.ts`. `updateRunStatus`. `src/runstore/sqlite/`. Every other `tryUpdateRunStatus` call.

**Verify.** The test that activates a queued run or covers `QueuedRunActivationAborted`. Search `tests` for `QueuedRunActivationAborted` or `reuseExistingRun`. Run that file, plus `npx vitest run tests/mcp.startRunParity.test.ts --hookTimeout 60000`. `npm run typecheck`.

**Done.** A queued run still becomes `running` once. A second activation still throws `QueuedRunActivationAborted` and does not start a second run. The status bus still emits only from `runChangeBus`, and only when the boolean is true.

---

### G2 — appendStageEvent

**After.** G1.

**Owns.** `appendLifecycleEventAndPatchExecution` in `src/runtime/stageRunner.ts`, and `appendStageEvent` on `RunStoreService`.

**Change.** Add `appendStageEvent` to the service with `Effect.tryPromise`. That one function calls it through `runEffect` and `runStoreFromInstance(store)`. The event argument and the optional attempt options stay the same. The execution-row patch below the append stays as it is, including the empty `catch` when the execution row does not exist yet.

**Leave.** The other `appendStageEvent` call sites in `pipelineScheduler.ts` and `runManager.ts`. `getStageExecution` and `updateStageExecution`.

**Verify.** `npx vitest run tests/runtime.pipeline.test.ts tests/runtime.stageWorker.test.ts tests/agent.activity.test.ts`

**Done.** A stage success still appends the lifecycle event and still patches the execution row. A missing execution row on a later patch still does not fail the stage.

---

### G3 — handle.next

**After.** G2.

**Owns.** `StagePortService` in `src/agent/stagePortEffect.ts`, and the `handle.next()` call in `runStageYieldLoop` in `src/runtime/stageRunner.ts`.

**Change.** Add `next` as `Effect.tryPromise` over `handle.next()`. The loop calls it through `runEffect`. There is no `StagePort` in that function, only a `StageHandle`. Build the layer from a port-shaped value whose `openStage` is unused, or add a `stageHandleLayer` that does not pretend to open. Do not require `runStage` on that value. `waiting_for_input` stays the branch that parks or returns `{ ok: false, reason: "skip-gates: stage requested wait" }`. A completed event still returns `event.result`. A rejected `next` still becomes the failure reason the loop already uses.

**Leave.** `deliverAnswer`. `runStageViaOpen`. Pi and Claude adapters. The `close` calls in `runStage`.

**Verify.** `npx vitest run tests/agent.stageHandle.test.ts tests/runtime.skipGates.test.ts tests/runtime.stageWorker.test.ts`

**Done.** A wait is still waiting. Skip-gates still fails with that reason string. A successful `next` still returns the stage result.

---

### G4 — Email routes

**After.** G3.

**Owns.** `src/server/emailRoutes.ts` only.

**Change.** The `await` calls on `triggers` and `accounts` in `handleEmailRoutes` go through `runEffect` of `Effect.tryPromise`. `EmailError` instances stay themselves. The `catch` at the bottom still maps a non-`EmailError` to `new EmailError("EMAIL_CONNECTION_FAILED", true)`. Status codes and JSON bodies stay as written. `EMAIL_RESOURCE_LIMIT` and `EMAIL_INVALID_INPUT` still come from the body reader. No mailbox secret, password, or raw provider body is logged or put on an error.

**Leave.** `src/email/**` adapters. `src/server/http.ts`. IMAP.

**Verify.** The email route tests. Search `tests` for `emailRoutes` or `/api/email`. Run those files. Do not run the opt-in smoke tests.

**Done.** Create, list, and the error responses keep today's status codes and `code` strings. `ui/` is unchanged.

## After G4

G4 is in. The next packages are [Effect migration spike, wave 9](effect-migration-spike-wave9.md).
