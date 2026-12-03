---
layout: default
title: Effect migration spike, wave 19
---

# Effect migration spike, wave 19

Eval runners and graders, outside the numbers and the promptfoo child. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Do not edit `src/evals/stats.ts`, `src/evals/scoring.ts`, or `src/evals/compare.ts`. Do not import promptfoo types outside `src/evals/engine/promptfoo/`. `FakeEngine` stays the test engine. No network. No real model. Graders read the normalized subject. The agent sample stays judge-free.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave19.md.
Do that package only.
```

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | S1 | `src/evals/runner/stageCaseRunner.ts` | Wave 18 is in |
| 2 | S2 | `src/evals/runner/agentCaseRunner.ts` | S1 |
| 3 | S3 | Graders under `src/evals/graders/` that perform I/O, one grader file per PR | S2 |
| 4 | S4 | `src/evals/triage/` classifiers’ injectable fetch / one-shot call, after store suggestions are on the service (wave 15 O3) | S3 |

### Shared change

**Owns.** That runner or grader file.

**Change.** Awaited I/O uses `runEffect`. A grader that cannot apply stays `EVAL_GRADER_NOT_APPLICABLE` at validation. Transcripts stay redacted before storage. Simulator and judge prompts are not edited unless the package is a prompt bump, and this spike is not a prompt bump.

**Leave.** `src/evals/engine/promptfoo/`. Cost-cap logic in the manager except the store calls already in wave 15.

**Verify.** The FakeEngine and case-runner tests for that file. No smoke. `npm run typecheck`.

**Done.** The case still grades the same way. No judge body in an error.

## After S4

Stop. Catalog loaders are [wave 20](effect-migration-spike-wave20.md).
