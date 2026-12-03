---
layout: default
title: Effect migration spike, wave 17
---

# Effect migration spike, wave 17

CLI commands under `src/cli/`. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

JSON documents and exit codes stay (`0` / `1` / `2` for `sf run`, host codes unchanged). `reportCliRun` stays the formatter. Do not edit `process.env` writes in `src/cli.ts`. Do not re-parse argv. A command that already returns a number still returns that number.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave17.md.
Do that package only.
```

| Order | Package | File | Starts when |
| --- | --- | --- | --- |
| 1 | Q1 | `src/cli/validateOutput.ts` and the validate command body | Wave 16 is in |
| 2 | Q2 | `src/cli/evalCommand.ts` | Q1 |
| 3 | Q3 | `src/cli/runsCommand.ts` | Q2 |
| 4 | Q4 | `src/cli/agentsCommand.ts` | Q3 |
| 5 | Q5 | `src/cli/triggerCommand.ts` | Q4 |
| 6 | Q6 | `src/cli/browserCommand.ts` | Q5 |
| 7 | Q7 | Each remaining `src/cli/*Command.ts` that still awaits I/O, one file per PR | Q6 |

### Shared change

**Owns.** That command file.

**Change.** Awaited host or store calls use `runEffect`. Failures that today print a line and return `1` still do. `UsageError`, `CliError`, and `HostError` stay the classes those files throw. `--json` still writes one stdout document.

**Leave.** `src/cli/runOutput.ts` except a call you must make to keep a signature compiling. `src/cli.ts`.

**Verify.** The `tests/cli.<command>.test.ts` for that command. `npm run typecheck`.

**Done.** Exit codes and stdout keys in that test are unchanged.

## After Q7

Stop. Agents are [wave 18](effect-migration-spike-wave18.md).
