---
layout: default
title: Effect migration spike, wave 15
---

# Effect migration spike, wave 15

Eval rows, trigger rows, and the project registry on `RunStore`. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Add each family to `RunStoreService` with `attempt`. Convert call sites in the directory named below, not the whole repo. `src/runstore/sqlite/` stays the implementation. Eval sessions stay hidden. Suggestion accept still goes through `putEvalReview`. The run token is never logged.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave15.md.
Do that package only.
```

| Order | Package | Methods | Call sites | Starts when |
| --- | --- | --- | --- | --- |
| 1 | O1 | `createEvalRun`, `insertEvalCases`, `upsertEvalResult`, `updateEvalRunProgress`, `finishEvalRun` | `src/evals/manager.ts` only | Wave 14 is in |
| 2 | O2 | `getEvalRun`, `listEvalRuns`, `listEvalResults`, `getEvalCases`, `putEvalReview`, `getEvalReviews` | `src/server/evalRoutes.ts` only, and only if K17 has not already wrapped those awaits. If it has, this package adds the service methods and points the existing `runEffect` at them | O1 |
| 3 | O3 | `upsertEvalSuggestions`, `listEvalSuggestions`, `dismissEvalSuggestions`, `acceptEvalSuggestions` | `src/evals/triage/` callers that touch the store, not the classifier | O2 |
| 4 | O4 | `upsertTrigger`, `getTrigger`, `listTriggers`, `recordTriggerFired`, `setTriggerNextRun`, `getTriggerAdapterState`, `setTriggerAdapterState` | `src/runtime/scheduleSource.ts` only | O3 |
| 5 | O5 | `ensureProject`, `listRegisteredProjects` | The project register call in `src/server/http.ts` `POST /api/projects` | O4 |

### Shared constraints

The engine still does not touch the store. `EvalRunManager` still persists through its existing callbacks if O1 would require the engine to gain a store import. In that case O1 wraps the manager’s own store calls and does not edit `src/evals/engine/`. Trigger cursor and UID watermark behavior stay. `acceptEvalSuggestions` still does not tag by itself beyond the store method it already calls.

**Verify.** `npx vitest run tests/evals.manager.test.ts` for O1, the eval route test for O2, the triage store test for O3, `tests/runtime.scheduleSource.test.ts` for O4, and the projects route test for O5. `npm run typecheck`.

**Done.** That family’s methods are on the service. The named directory no longer calls those methods on the raw store.

## After O5

Stop. MCP is [wave 16](effect-migration-spike-wave16.md).
