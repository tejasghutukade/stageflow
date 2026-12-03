---
layout: default
title: Effect migration spike, wave 18
---

# Effect migration spike, wave 18

Project agents and the operator agent. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Eval sessions stay hidden. The eval tool gate stays fail-closed. `AgentError` codes and `httpStatus` stay. Do not edit Pi session internals in `src/agents/runtime/piRuntime.ts` beyond the named call. Do not edit generative UI ownership rules.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave18.md.
Do that package only.
```

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | R1 | `src/agents/errors.ts` stays. Convert awaited store and service calls in `src/agents/service.ts` that list or load a revision. One method group (list) | Wave 17 is in |
| 2 | R2 | Turn start and finish in `src/agents/service.ts` or the turn-lifecycle module that owns transitions | R1 |
| 3 | R3 | Approvals path. Eval sessions still create no approval row | R2 |
| 4 | R4 | `src/operatorAgent/` host that opens a session. Not the workshop chat UI | R3 |

### Shared change

**Owns.** The file and methods named above.

**Change.** Awaited I/O uses `runEffect`. Lists and counts that exclude eval sessions still exclude them. Passing `includeEval` stays limited to eval code.

**Leave.** `src/agents/evalGate.ts` policy. Channel adapters for agents. `ui/`.

**Verify.** `npx vitest run tests/agents.*.test.ts` closest to the method, and a test that proves eval sessions stay hidden. `npm run typecheck`.

**Done.** Operator-facing list and count tests still omit eval sessions. Error codes are unchanged.

## After R4

Stop. Evals outside the store are [wave 19](effect-migration-spike-wave19.md).
