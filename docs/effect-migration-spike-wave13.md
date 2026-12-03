---
layout: default
title: Effect migration spike, wave 13
---

# Effect migration spike, wave 13

Run reads. `RunStoreService` already has `readRunMeta`, `getWorkspaceDir`, `createRun`, `tryUpdateRunStatus`, `updateRunStatus`, and `appendStageEvent`. This spike adds the read methods a run view needs, then moves `src/runread/` onto them. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Do not edit `src/runstore/sqlite/`. The `RunStore` methods stay `Promise`. `StoreOpenError` and `StoreSchemaError` stay the same instances, through the existing `attempt` helper in `src/runstore/runStoreEffect.ts`. `runEffect` is `src/effect/runEffect.ts`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave13.md.
Do that package only.
```

| Order | Package | Methods | Call sites | Starts when |
| --- | --- | --- | --- | --- |
| 1 | M1 | `readRun` | `src/runread/waitingGates.ts`, `src/runread/waitRun.ts` | Wave 12 is in |
| 2 | M2 | `readTaskYaml`, `readPipelineBody`, `readRunOrigin` | Those three functions’ callers in `src/runread/` and `src/runtime/pipelineRunner.ts` only | M1 |
| 3 | M3 | `listRuns`, `listRunStatRows`, `listRunOverviewRows` | `src/server/http.ts` `GET /api/runs` only if L1 has not already wrapped that branch. Otherwise the first remaining caller in `src/runtime/` | M2 |
| 4 | M4 | `getRunBySubmission`, `findRunByDispatchKey` | The dispatch-key lookup in `src/runtime/runManager.ts` or `pipelineRunner.ts`, whichever calls it | M3 |

### Shared change

**Owns.** `src/runstore/runStoreEffect.ts` for the new methods, and the call sites named above.

**Change.** Add the methods with `attempt`. Replace only the named call sites. A missing run still throws the same error the caller throws today (`Run not found`, or the existing class). `waitRun.ts` still polls. Do not replace the poll loop with `Effect.repeat` in this spike.

**Leave.** Eval, trigger, and project methods. `src/index.ts`. SQL.

**Verify.** `npx vitest run tests/mcp.readArtifact.test.ts tests/runtime.pipeline.test.ts`. The test that covers the function you edited. `npm run typecheck`.

**Done.** The new method is on the service. Unnamed call sites of that method may remain and are wave 14’s problem only if they are stage-execution methods. Other leftover `readRun` call sites stay until a package in this spike names them. M1’s **Done** includes converting every `readRun` call under `src/runread/`.

## After M4

Stop. Stage execution and delete are [wave 14](effect-migration-spike-wave14.md).
