---
layout: default
title: Effect migration spike, wave 20
---

# Effect migration spike, wave 20

Catalog loaders that still return `LoadOutcome` without an Effect body. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

`toolRequires` and `cloneChain` already use Effect. Exported functions stay `LoadOutcome` or `Promise`. Finding codes stay. Do not edit YAML fixtures or `src/config/legacyYaml.ts`. Do not edit the four modules the console typechecks.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave20.md.
Do that package only.
```

| Order | Package | File | Starts when |
| --- | --- | --- | --- |
| 1 | T1 | `src/config/loadStage.ts` (pure parse path that returns `LoadOutcome`) | Wave 19 is in |
| 2 | T2 | `src/config/loadTask.ts` | T1 |
| 3 | T3 | `src/config/loadTrigger.ts` | T2 |
| 4 | T4 | `src/config/loadEval.ts` | T3 |
| 5 | T5 | `src/config/loadPipeline.ts`, only the validation and merge steps that do not write | T4 |
| 6 | T6 | Remaining `src/config/load*.ts` and pure `parse*.ts` that return `LoadOutcome`, one file per PR | T5 |

### Shared change

**Owns.** That loader.

**Change.** The body may use `Effect.gen`. Failures become `loadFailure` with the same issue codes. Success becomes `loadSuccess`. Sync exports use `Effect.runSync(Effect.result(...))`. Async exports use `runEffect` and still return `LoadOutcome` or throw the class they already throw.

**Leave.** `fileCatalogSource.ts` disk format. Write paths (`writeEval.ts`, `writeDataset.ts`).

**Verify.** The `tests/config.*.test.ts` for that loader. `npm run typecheck`.

**Done.** Issue codes and the exported type are unchanged.

## After T6

Stop. Channel providers are [wave 21](effect-migration-spike-wave21.md).
