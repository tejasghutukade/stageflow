---
layout: default
title: Effect migration spike, wave 14
---

# Effect migration spike, wave 14

Stage execution rows, cancel reason, delete, and store `close`. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Same bridge as wave 13: add the method on `RunStoreService` with `attempt`, then convert the named call sites with `runEffect` and `runStoreFromInstance`. Do not edit `src/runstore/sqlite/`. Do not change status strings. `updateRunStatus` is already done.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave14.md.
Do that package only.
```

| Order | Package | Methods | Call sites | Starts when |
| --- | --- | --- | --- | --- |
| 1 | N1 | `createStageExecution`, `getStageExecution`, `updateStageExecution` | `appendLifecycleEventAndPatchExecution` and `ensureStageExecution` in `src/runtime/stageRunner.ts` | Wave 13 is in |
| 2 | N2 | `listStageExecutions`, `countStageAttempts`, `listInterruptedStageExecutions` | The calls in `src/runtime/runRetryCoordinator.ts` and `src/runtime/stageRecovery.ts` | N1 |
| 3 | N3 | `setCancelReason` | The cancel path in `src/runtime/runManager.ts` that already writes `cancelled` | N2 |
| 4 | N4 | `deleteRun` | The single GC or delete call in `src/server/http.ts` (`POST /api/runs/gc`) or `src/runtime/runManager.ts`, whichever performs the delete. One call. | N3 |
| 5 | N5 | `close` | `src/server/shutdown.ts` only | N4 |

### Shared constraints

`getStageExecution` missing on attempt 1 still creates the row. A missing row on a later attempt still throws `Stage execution not found`. `setCancelReason` still runs after the status write on cancel, and the 409 for a finished run stays. `close` still runs on shutdown. A close failure still follows the exit-code path shutdown already has (`0`, `5`, `6`). Do not reorder telemetry flush and stage drain.

**Verify.** `npx vitest run tests/runtime.pipeline.test.ts tests/runtime.cancelRun.test.ts tests/server.shutdown.test.ts`. `npm run typecheck`.

**Done.** The named call sites use the service. Other call sites of the same method are listed in the PR and left for the next package only if this package’s **Call sites** line names just one of them.

## After N5

Stop. Eval and trigger rows are [wave 15](effect-migration-spike-wave15.md).
