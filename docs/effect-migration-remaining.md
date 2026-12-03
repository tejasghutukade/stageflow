---
layout: default
title: Effect migration, remaining spikes
---

# Effect migration, remaining spikes

Waves 0–23 are written, and their packages are implemented. There is no wave 24 document. A new I/O module needs one before it is migrated.

The rules stay [Effect migration (contributors)](effect-migration.md).

## Done (implemented)

| Spike | Packages | Document |
| --- | --- | --- |
| First | E0–E17 | [effect-migration-spike.md](effect-migration-spike.md) |
| Wave 7 | F1–F5. F6 did not start | [effect-migration-spike-wave7.md](effect-migration-spike-wave7.md) |
| Wave 8 | G1–G4 | [effect-migration-spike-wave8.md](effect-migration-spike-wave8.md) |
| Wave 9 | H1–H4 | [effect-migration-spike-wave9.md](effect-migration-spike-wave9.md) |
| Wave 10 | I1–I6 | [effect-migration-spike-wave10.md](effect-migration-spike-wave10.md) |

`updateRunStatus` production calls are on `RunStoreService`. `RunStore` still has many methods that are not.

## Waves 11–23 (implemented)

| Order | Spike | What it covers | Document |
| --- | --- | --- | --- |
| 1 | Wave 11 | Route modules under `src/server/` that do not import Effect | [wave 11](effect-migration-spike-wave11.md) |
| 2 | Wave 12 | Route families still inline in `src/server/http.ts` (L1–L6) | [wave 12](effect-migration-spike-wave12.md) |
| 3 | Wave 13 | Run reads and the rest of `src/runread/` | [wave 13](effect-migration-spike-wave13.md) |
| 4 | Wave 14 | Stage-execution, cancel, delete, and `close` on the store | [wave 14](effect-migration-spike-wave14.md) |
| 5 | Wave 15 | Eval, trigger, and project rows on the store | [wave 15](effect-migration-spike-wave15.md) |
| 6 | Wave 16 | MCP tool handlers | [wave 16](effect-migration-spike-wave16.md) |
| 7 | Wave 17 | CLI commands | [wave 17](effect-migration-spike-wave17.md) |
| 8 | Wave 18 | Project agents and the operator agent | [wave 18](effect-migration-spike-wave18.md) |
| 9 | Wave 19 | Eval runner, outside the numbers and the promptfoo child | [wave 19](effect-migration-spike-wave19.md) |
| 10 | Wave 20 | Catalog loaders that still return `LoadOutcome` directly | [wave 20](effect-migration-spike-wave20.md) |
| 11 | Wave 21 | Channel providers and the channel host | [wave 21](effect-migration-spike-wave21.md) |
| 12 | Wave 22 | Named remaining source directories (git, browser hosts, functions, identity, guide, workshop, artifacts, archive, update, diagnostics, preflight, projection, net, compaction wiring, genui, tools) | [wave 22](effect-migration-spike-wave22.md) |
| 13 | Wave 23 | Leftovers earlier spikes deferred: remaining `http.ts` families, host bootstrap, a2a, memory, email, project, catalog, config writes, agent auth/MCP isolation, hosted runtime, hitl, toolkit, leftover runtime adapters | [wave 23](effect-migration-spike-wave23.md) |

## Implemented

Waves 11–23 are implemented on this branch. `npm run typecheck` passes. Public CLI, HTTP, MCP, and YAML signatures were kept at the Promise boundary (`runEffect` / `Effect.tryPromise`).

Call sites outside a package’s named files can still use the raw `RunStore` promise. `src/runstore/sqlite/` was not rewritten. A new I/O module with no package needs a wave 24 document before it is migrated.

## Not a spike

These stay as they are. A package that needs to change them is scoped wrong.

- `ui/`, and the four root modules the console typechecks: `workshopCatalogFilenames`, `runStatusClock`, `guide/cardContract`, `functions/accessDeclaration`.
- `src/runstore/sqlite/`, including migrations. New store methods delegate to the existing `RunStore` interface.
- Product telemetry: `src/telemetry/registry.ts`, consent, the relay, and `posthogSink.ts`. Route wiring in wave 11 may call the existing emitter. It does not add an event.
- `src/evals/stats.ts`, `src/evals/scoring.ts`, `src/evals/compare.ts`.
- Compaction prompt text, `COMPACTION_PROMPT_VERSION`, and the clearing rules in `src/compaction/`.
- `src/owner/ownerScope.ts`.
- `src/types/` and `src/logging/` (redaction).
- Pi and Claude session mechanics in `src/agent/piAdapter.ts` and `src/agent/claudeAdapter.ts`. `runStageViaOpen` already goes through `StagePortService`.
- Public types exported from `src/index.ts`. Internal Effect values stop at the Promise boundary.
- `src/cli.ts` writes to `process.env`.
- `src/errors/`, `src/prompt/`, and `src/util/` when they have no I/O.
