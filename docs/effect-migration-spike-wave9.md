---
layout: default
title: Effect migration spike, wave 9
---

# Effect migration spike, wave 9

This is the work order after [wave 8](effect-migration-spike-wave8.md). G1 through G4 are in. The rules are still [Effect migration (contributors)](effect-migration.md).

One package is one change, handed to one worker. A package does not start until every id in its **After** line is on the branch it starts from.

## How to hand a package off

Paste this, with the id filled in:

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave9.md.
Do that package only. Do not start the next id.
Keep the exported signatures and the error codes listed in the package.
When you are done, run the verify commands in the package and report what stayed the same.
```

## Already in place

- `RunStoreService` has `createRun`, `tryUpdateRunStatus`, `readRunMeta`, `getWorkspaceDir`, and `appendStageEvent`.
- `StagePortService` has `open`, `next`, and `close`. The yield loop calls `next` through `stageHandleLayer`.
- `runStageViaOpen` in `src/agent/port.ts` still calls `openStage`, `handle.next`, and `handle.close` directly. Pi, Claude, and the fake agent call this function for `runStage`.

## What this spike does not take

- `src/index.ts`, CLI JSON, exit codes, MCP schemas, YAML, and `ui/`.
- `src/runstore/sqlite/`, `src/agent/piAdapter.ts`, and `src/agent/claudeAdapter.ts`. Editing `runStageViaOpen` is enough. Those adapters keep calling it.
- `src/runtime/runChangeBus.ts`. Its `updateRunStatus` still emits on the bus.
- `src/server/http.ts` as a file.
- Every remaining `updateRunStatus` call. This spike takes two named ones.

## Order

| Order | Package | Starts when |
| --- | --- | --- |
| 1 | H1 | Now. Wave 8 is in. |
| 2 | H2 | H1 is in. |
| 3 | H3 | H2 is in. |
| 4 | H4 | H3 is in. |

Serial.

---

### H1 — Terminal run status

**After.** Wave 8.

**Owns.** `updateRunStatus` on `RunStoreService` in `src/runstore/runStoreEffect.ts`. The `store.updateRunStatus(runId, status)` line inside `writeTerminalRunStatus` in `src/runtime/pipelineScheduler.ts`.

**Change.** Add `updateRunStatus(runId, status) => Effect<void, Error>` through the existing `attempt` helper. `RunStore.updateRunStatus` stays `Promise<void>`. `writeTerminalRunStatus` calls it with `runEffect` and `runStoreFromInstance(store)`. The cancelled check stays first: `readRunMeta`, and if `meta.status === "cancelled"`, return without writing. `finaliseStoredRunManifest(...).catch(() => undefined)` stays after a successful write.

**Leave.** Every other `updateRunStatus` call, including `runChangeBus.ts` and `pipelineRunner.ts`. `readRunMeta` in this function stays a direct store call.

**Verify.** `npx vitest run tests/runtime.pipeline.test.ts tests/runtime.skipGates.test.ts` and any test that mentions a cancelled run not being overwritten. Search `tests` for `writeTerminalRunStatus` or `cancelled`. `npm run typecheck`.

**Done.** A succeeded or failed run still gets that status. A cancelled run stays cancelled. The manifest finalise failure is still ignored.

---

### H2 — Swallowed fail mark

**After.** H1.

**Owns.** The `.catch` on `executeStages` in `src/runtime/pipelineRunner.ts` that does `prepared.store.updateRunStatus(prepared.run.runId, "failed").catch(() => undefined)`.

**Change.** That status write uses the `updateRunStatus` method added in H1, through `runEffect` and `runStoreFromInstance(prepared.store)`. The outer `.catch(() => undefined)` stays, so a store failure while marking the run failed still does not replace the original execution error.

**Leave.** `writeTerminalRunStatus`. Other `updateRunStatus` calls.

**Verify.** `npx vitest run tests/runtime.pipeline.test.ts tests/cli.run.validationGate.test.ts --hookTimeout 60000`. `npm run typecheck`.

**Done.** An execution throw still marks the run failed when the store accepts the write. A store throw on that mark is still swallowed.

---

### H3 — runStageViaOpen

**After.** H2.

**Owns.** `runStageViaOpen` in `src/agent/port.ts` only.

**Change.** Open, `next`, and `close` go through `StagePortService` and `runEffect` or `Effect.runSyncExit` for the synchronous `open`. Use `stagePortFromInstance` for open and close. Use `stageHandleLayer` or `next(handle)` for the wait. These stay true:

- `waiting_for_input` returns `{ ok: false, reason: "stage requested wait; use openStage/deliverAnswer" }`.
- A completed event returns `event.result`.
- `close` still runs in `finally`. If `close` throws today, it still throws. Do not add a swallow.

**Leave.** `src/agent/piAdapter.ts`, `src/agent/claudeAdapter.ts`, `src/agent/fakeAgent.ts`, and `runStageYieldLoop`.

**Verify.** `npx vitest run tests/agent.port.contract.test.ts tests/agent.stageHandle.test.ts tests/agent.piAdapter.test.ts`. If a piAdapter test file name differs, run the closest non-smoke file that calls `runStage`. `npm run typecheck`.

**Done.** The three adapters are untouched. A wait is still that reason string. A success is still the stage result.

---

### H4 — Memory routes

**After.** H3.

**Owns.** `src/server/memoryRoutes.ts` only.

**Change.** Awaited `memory` host calls go through `runEffect` of `Effect.tryPromise`. A `MemoryError` stays that instance so the existing `STATUS` map still picks the HTTP status. `MEMORY_TOO_LARGE` from the body reader stays. JSON bodies and codes stay as written. Do not log memory card text.

**Leave.** `src/memory/**`. `src/server/http.ts`. `ui/`.

**Verify.** `npx vitest run tests/memory.routes.test.ts`. `npm run typecheck`.

**Done.** The status codes in the `STATUS` record are unchanged. No `ui/` edit.

## After H4

H1 through H4 are in. The remaining `updateRunStatus` calls are [Effect migration spike, wave 10](effect-migration-spike-wave10.md).
