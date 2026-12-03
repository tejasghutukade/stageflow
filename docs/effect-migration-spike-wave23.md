---
layout: default
title: Effect migration spike, wave 23
---

# Effect migration spike, wave 23

Directories and host paths that earlier spikes left for a later pass and that wave 22 did not name. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

This is the last planned spike. After W12, re-read `src/` once. If a new I/O module still has no package, add a wave 24 document. Do not invent packages inside this file after W12.

Architecture allowlists, `process.env`, and module-state rules still apply. Do not put Effect in `ui/`. Do not rewrite `src/runstore/sqlite/`. Do not change public types in `src/index.ts`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave23.md.
Do that package only.
```

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | W1 | Remaining pathname branches in `src/server/http.ts` after L6. One pathname family per PR. The worker names the pathnames in the PR | Wave 22 is in |
| 2 | W2 | `src/server/bootstrap.ts`, `src/server/createHttpHost.ts`, and `src/server/mcpHost.ts`, one file per PR | W1 finished for every remaining `http.ts` family that awaits I/O, or the PR lists the remaining pathnames and parks them |
| 3 | W3 | `src/a2a/` service and store | W2 |
| 4 | W4 | `src/memory/` host | W3 |
| 5 | W5 | `src/email/` adapter and trigger dispatch | W4 |
| 6 | W6 | `src/project/` (`starters.ts`, ensure-roots, context resolve). One file per PR | W5 |
| 7 | W7 | `src/catalog/` revision compile | W6 |
| 8 | W8 | `src/config/writeEval.ts`, `src/config/writeDataset.ts`, and `src/config/fileCatalogSource.ts`, one file per PR | W7 |
| 9 | W9 | `src/agent/providerAuth.ts`, `src/agent/oauthSessionManager.ts`, and `src/agent/piIsolatedMcp*.ts`. One file per PR. Do not edit `piAdapter.ts` or `claudeAdapter.ts` session mechanics | W8 |
| 10 | W10 | `src/hosted/runtime.ts` beyond the cancel `updateRunStatus` already done in I6. One method group per PR | W9 |
| 11 | W11 | `src/hitl/qaTrail.ts` | W10 |
| 12 | W12 | `src/toolkit/` guards that await the agent service, and remaining `src/runtime/` adapters that still perform I/O (`stageWorker.ts`, `stageMcpHost.ts`, `sandbox*.ts`, github poll and email trigger sources). One file per PR | W11 |

### Shared change

**Owns.** The named file or pathname family.

**Change.** Awaited I/O uses `runEffect` or an existing `*Service`. Error codes, HTTP status, MCP `isError`, and CLI exit codes stay. Secrets, tokens, and provider bodies stay out of logs and responses. A2A and memory still write only under their existing roots. Email IMAP failures keep their existing codes. Catalog compile still returns the same finding codes. Hosted start and wait still match the CLI/MCP parity tests. Eval sessions stay hidden wherever a list is built.

**Leave.** Domain rules in `AGENTS.md` for that area. `ui/`. `src/runstore/sqlite/`. Compaction prompt text. Telemetry registry and consent. The four modules the console typechecks.

**Verify.** The existing tests for that directory or pathname. For W1 and W2, the `tests/server.*.test.ts` that hits the branch. For W10, `tests/hosted.*.test.ts` or the closest parity test. `npm run typecheck`. Architecture tests if the package touches an allowlisted adapter.

**Done.** Behavior tests for that ownership pass. No new allowlist row without a PR note that it is a new adapter.

## After W12

Stop. Re-read [effect-migration-remaining.md](effect-migration-remaining.md) and `ls src/`. If every I/O directory is A, B, or C in that inventory, the spike docs are complete and implementation of wave 11 may start. If a directory remains, open wave 24. Do not start implementation from this file’s packages until the remaining list says the documents are complete.
