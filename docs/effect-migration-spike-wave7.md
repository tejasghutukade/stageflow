---
layout: default
title: Effect migration spike, wave 7
---

# Effect migration spike, wave 7

This is the work order after [the first spike](effect-migration-spike.md). Packages E0 through E17 are already on this branch. The rules are still [Effect migration (contributors)](effect-migration.md). This page names the next packages.

One package is one change, handed to one worker. A package does not start until every id in its **After** line is on the branch it starts from.

## How to hand a package off

Paste this, with the id filled in:

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave7.md.
Do that package only. Do not start the next id.
Keep the exported signatures and the error codes listed in the package.
When you are done, run the verify commands in the package and report what stayed the same.
```

## Already in place

Workers start from this, and do not redo it.

- `effect` 4.x and `runEffect` in `src/effect/runEffect.ts`.
- `startPreflightEffect` and `runStartPreflight` in `src/runtime/pipelineRunner.ts`. The early `RunManager` check maps a failed `Exit` to `{ ok: false, status: 400, code }`. `preparePipeline` still throws the same `PipelinePreflightError`.
- `RunStoreService` in `src/runstore/runStoreEffect.ts` has `readRunMeta` and `getWorkspaceDir` only.
- `StagePortService.close` is used by the four `handle.close` calls in `runStage`. `openStage` is still the sync method on `StagePort`.
- Port layers for secrets, catalog, eval engine, model access, telemetry sink, triggers, and the browser runner. The sink, trigger, and browser-runner layers are used from tests.

## What this spike does not take

- `src/index.ts` export types.
- CLI JSON, exit codes `0` / `1` / `2`, and host exit codes.
- MCP tool schemas, Zod inputs, TypeBox specs, YAML fixtures, and `src/config/legacyYaml.ts`.
- `ui/`, and `workshopCatalogFilenames`, `runStatusClock`, `guide/cardContract`, `functions/accessDeclaration`.
- `src/evals/stats.ts`, `src/evals/scoring.ts`, `src/evals/compare.ts`.
- `src/server/http.ts` and `src/runtime/runManager.ts` as files. A package may change the one call it names.
- `src/agent/piAdapter.ts`, `src/agent/claudeAdapter.ts`, and `src/runstore/sqlite/`.
- A second `ModelRuntime.create`. The only production call stays in `src/models/localModelAccess.ts`.
- New telemetry events, and any `Effect.retry` around a channel send.
- `owner/ownerScope.ts`.

## Order

| Order | Package | Starts when |
| --- | --- | --- |
| 1 | F1 | Now. E17 is in. |
| 2 | F2 | F1 is in. |
| 3 | F3 | F2 is in. |
| 4 | F4 | F3 is in. |
| 5 | F5 | F4 is in. |
| 6 | F6 | Only if a package above changed a JSON body the console reads. Otherwise it does not start. |

These are serial. The files barely overlap, and each one changes how a run starts, schedules, or sends. One runtime change is in flight at a time.

---

### F1 — createRun

**After.** E17.

**Owns.** `src/runstore/runStoreEffect.ts`. The one `this.options.store.createRun` call in `src/runtime/runManager.ts` (the admission path that creates the run row). A test only if a type breaks.

**Change.** Add `createRun` to `RunStoreService`, implemented with `Effect.tryPromise` over the existing `RunStore`. Keep `StoreOpenError` and `StoreSchemaError` as the same instances. The `RunManager` call uses `runEffect` and `runStoreFromInstance(this.options.store)`. `createRun`'s argument and `CreatedRun` result stay the same. The method stays a `Promise` on the `RunStore` interface.

**Leave.** Every other store method, including `tryUpdateRunStatus`, `updateRunStatus`, `appendStageEvent`, and `close`. `src/runstore/sqlite/`. Writes from anywhere except that one `createRun` call.

**Verify.** `npx vitest run tests/cli.run.validationGate.test.ts tests/mcp.startRunParity.test.ts --hookTimeout 60000` and the closest `tests/runstore*.test.ts` that creates a run. `npm run typecheck`.

**Done.** A created run still has the same id and status. A store failure still surfaces as the same error class. The new file does not import `better-sqlite3` or `src/telemetry`.

---

### F2 — Scheduler gate

**After.** F1.

**Owns.** The in-flight loop in `src/runtime/pipelineScheduler.ts` (the `inFlight` set, `activeCount`, and the `while (!allTerminal())` body that starts stages). Do not reformat the rest of the file.

**Change.** Each stage task that is added to `inFlight` may be started through `runEffect` of an Effect that wraps the existing start function. The loop stays a loop. `Promise.race` with the existing 25ms tick stays, unless the same wakeup is expressed with an Effect that still wakes on the same interval and still stops when `inFlight` is empty. `activeCount >= maxActiveStagesPerRun` stays the gate. Use the `maxActiveStagesPerRun` value the scheduler already received. Do not read `process.env`. Do not pass `concurrency: "unbounded"`. `Infinity` stays the current unlimited behavior of that comparison. It is not converted into an Effect concurrency option.

**Leave.** `pickRunnable`, join skips, function-route replay, browser teardown at the bottom of the function, and `src/runtime/runManager.ts`.

**Verify.** `npx vitest run tests/runtime.cloneChain.sequential.test.ts tests/runtime.cloneChain.parallel.test.ts tests/runtime.pipeline.test.ts tests/runtime.skipGates.test.ts`

**Done.** Two independent stages still run together when the cap allows it. A cap of one still runs them one at a time. A waiting stage still stops the loop instead of becoming a failure. No fixture YAML edits.

---

### F3 — openStage

**After.** F2.

**Owns.** `src/agent/stagePortEffect.ts` and the `agent.openStage(...)` call in `src/runtime/stageAttemptBootstrap.ts`. That call is synchronous today: `openStage(input: StageRunInput): StageHandle`.

**Change.** Add `open` to `StagePortService` with `Effect.sync` or `Effect.try`, not `Effect.tryPromise`, unless you find that this call returns a Promise. Provide `stagePortFromInstance(agent)` at that call. A thrown error from `openStage` must still become the `{ ok: false, reason }` result `openStageAttempt` already returns. `runEffect` is async. If using it would force an extra tick around a sync open, use `Effect.runSyncExit` and `Cause.squash` so the handle is still returned on the same turn. `close` stays as it is.

**Leave.** `src/agent/piAdapter.ts`, `src/agent/claudeAdapter.ts`, `src/runtime/stageRunner.ts`, and the other `openStageAttempt` callers (`stageWorker.ts`, `resumeTimedOut.ts`, `resumeReconstruct.ts`). They call `openStageAttempt`, which is the function you are changing, so they pick up the new body without edits.

**Verify.** `npx vitest run tests/agent.port.contract.test.ts tests/agent.stageHandle.test.ts tests/runtime.stageWorker.test.ts`

**Done.** Pi and Claude are not edited. A failed open is still `{ ok: false, reason }` with the same reason text. Waiting and `{ ok: false }` stage results stay data.

---

### F4 — Browser profile routes

**After.** F3.

**Owns.** `src/server/browserProfileRoutes.ts` only.

**Change.** The handler body may use Effect for `catalog.list`, `catalog.get`, `catalog.remove`, and the other catalog calls already in this file. Bridge with `runEffect`. Status codes and JSON bodies stay the ones in this file, including `400` `{ code: "invalid_profile_name" }` and the error classes `InvalidProfileKeyError`, `LoginFlowError`, and `ProfileCatalogError`. Responses still carry sites, times, and flags only.

**Leave.** `src/server/http.ts`. Profile storage, login flow, and YAML. Do not add a path or a cookie to a response.

**Verify.** The vitest file that covers `/api/browser/profiles`. Search `tests` for `browserProfile` or `profiles`. Run that file.

**Done.** List, show, and delete still return today's status codes. No cookie, token, or folder path in a body.

---

### F5 — Channel send ledger

**After.** F4.

**Owns.** `send` in `src/channels/ledger.ts`.

**Change.** The body of `send` may be an Effect, bridged so the method still returns `Promise<SendReceipt>` and still throws `ChannelError`. These stay true:

- `CHANNEL_SEND_OUTCOME_UNKNOWN` is not retryable. `Effect.retry` is not applied.
- A record already in `unknown`, or a second send whose receipt was not stored, throws `CHANNEL_SEND_OUTCOME_UNKNOWN` and does not call `submit` again.
- `CHANNEL_OPERATION_CONFLICT` is still the result when the same key is reused with a different hash.
- A definite failure still records `failed` and still carries the original `ChannelError` code.
- `persist` failures on the unknown path still become `CHANNEL_SEND_OUTCOME_UNKNOWN`.

**Leave.** Provider files under `src/channels/providers/`. `src/channels/http.ts`. Connection YAML and secrets. Do not resend from a new key inside this function.

**Verify.** The channel ledger tests. Search `tests` for `ledger` or `channels.send`. Run those files. Also run `tests/channels.metaFixture.test.ts` if it exists and you did not intend to change it. It must still pass without regenerating the fixture.

**Done.** An unknown outcome is never submitted twice. The error `code` strings are unchanged.

---

### F6 — Console

**After.** F5, and only when a package in this spike changed a JSON body a console client parses.

**Owns.** Nothing unless that condition is true. The worker's first job is to check the diffs of F1 through F5. If no response body, CLI JSON document, or MCP payload changed, stop and report that F6 does not start.

**Change.** If a body did change, the bytes must be put back. The console is not rewritten onto Effect. `ui/package.json` does not gain an `effect` dependency.

**Verify.** The test that locked the body that drifted, plus `npm run ui:test` only if a `ui/` file was edited. The default is that no `ui/` file is edited.

**Done.** The console still reads the same JSON. This spike adds no Effect import under `ui/`.

## After F6

F6 did not start. The next packages are [Effect migration spike, wave 8](effect-migration-spike-wave8.md).
