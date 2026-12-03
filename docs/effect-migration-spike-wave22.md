---
layout: default
title: Effect migration spike, wave 22
---

# Effect migration spike, wave 22

Remaining source directories that still perform I/O outside the earlier spikes. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

This spike is a queue. Each package is one directory or one named module. Architecture allowlists, `process.env`, and module-state rules still apply. Do not add `fs`, `child_process`, or `better-sqlite3` to a new file. Do not put Effect in `ui/`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave22.md.
Do that package only.
```

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | V1 | `src/git/` | Wave 21 is in |
| 2 | V2 | `src/browser/` hosts not already on Effect (local host, login host). One host file per PR | V1 |
| 3 | V3 | `src/functions/` executor and service, one file per PR | V2 |
| 4 | V4 | `src/identity/` runtime and store, not the order-API contract docs | V3 |
| 5 | V5 | `src/guide/` present and save paths that do not import `src/agents/` genui | V4 |
| 6 | V6 | `src/workshop/` | V5 |
| 7 | V7 | `src/artifacts/` and `src/archive/` | V6 |
| 8 | V8 | `src/update/` | V7 |
| 9 | V9 | `src/diagnostics/`, `src/preflight/`, `src/projection/`, `src/net/`, one directory per PR | V8 |
| 10 | V10 | `src/compaction/` session wiring only: resource acquire/release and tool-result I/O. Do not change prompt text or `COMPACTION_PROMPT_VERSION` | V9 |
| 11 | V11 | `src/genui/` ports and budgets that await. Do not change kind validation codes | V10 |
| 12 | V12 | `src/tools/` that perform I/O (`ask_operator`, `publishArtifact`, and neighbors), one tool file per PR | V11 |

### Shared change

**Owns.** The named directory or file.

**Change.** Awaited I/O uses `runEffect` or an existing service. Error codes stay. Secrets stay scrubbed. Browser env stays byte-identical across attempts. Function grants and access declarations stay. Compaction still falls back to Pi’s default on failure.

**Leave.** Domain rules listed in `AGENTS.md` for that area. `ui/`.

**Verify.** The existing tests for that directory. `npm run typecheck`. Architecture tests if the package touches an allowlisted adapter.

**Done.** Behavior tests for that directory pass. No new allowlist row without a PR note that it is a new adapter.

## After V12

Stop. Directories and host paths this wave did not name are [wave 23](effect-migration-spike-wave23.md).
