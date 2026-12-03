---
layout: default
title: Effect migration spike, wave 11
---

# Effect migration spike, wave 11

Route modules under `src/server/` that do not yet import Effect. The list of spikes is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

One package is one file. Serial. The handler’s exported signature stays. Awaited I/O goes through `runEffect` (`src/effect/runEffect.ts`) of `Effect.tryPromise`. If the rejection is the error class that file already catches, `catch` returns that same instance. Status codes, JSON keys, and error `code` strings stay. No secret, token, cookie, or provider body is logged. Do not edit `src/server/http.ts` or `ui/`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave11.md.
Do that package only.
```

| Order | Package | File | Starts when |
| --- | --- | --- | --- |
| 1 | K1 | `src/server/archiveRoutes.ts` | Now |
| 2 | K2 | `src/server/artifactRoutes.ts` | K1 |
| 3 | K3 | `src/server/channelRoutes.ts` | K2 |
| 4 | K4 | `src/server/triggerRoutes.ts` | K3 |
| 5 | K5 | `src/server/providerRoutes.ts` | K4 |
| 6 | K6 | `src/server/updateRoutes.ts` | K5 |
| 7 | K7 | `src/server/guideRoutes.ts` | K6 |
| 8 | K8 | `src/server/functionRoutes.ts` | K7 |
| 9 | K9 | `src/server/agentRoutes.ts` | K8 |
| 10 | K10 | `src/server/agentAuthorRoutes.ts` | K9 |
| 11 | K11 | `src/server/internalAgentRoutes.ts` | K10 |
| 12 | K12 | `src/server/a2aRoutes.ts` | K11 |
| 13 | K13 | `src/server/liveViewRoutes.ts` | K12 |
| 14 | K14 | `src/server/telemetryRoutes.ts` | K13 |
| 15 | K15 | `src/server/identityRoutes.ts` | K14 |
| 16 | K16 | `src/server/identitySetupRoutes.ts` | K15 |
| 17 | K17 | `src/server/evalRoutes.ts` | K16 |
| 18 | K18 | `src/server/evalInternalRoutes.ts` | K17 |
| 19 | K19 | `src/server/evalTriageRoutes.ts` | K18 |

Already on Effect, and not in this spike: `memoryRoutes.ts`, `emailRoutes.ts`, `browserProfileRoutes.ts`, `projectMcpRoutes.ts`.

### Shared change

**Owns.** That one route file.

**Change.** Each `await` of a host, store, or service in the handler uses `runEffect` / `Effect.tryPromise`. Existing `instanceof` branches still see the same error class. Archive responses still omit paths and archive contents. Artifact responses still omit secrets. Channel routes do not resend. Telemetry routes do not add an event or change consent. Eval routes do not log the run token or a judge body. Identity routes do not log tokens. Live view routes do not change the frame protocol.

**Leave.** The module under `src/` that the route calls (`src/archive/`, `src/identity/`, and the rest). Those are wave 22 or their own spike. `src/server/http.ts`.

**Verify.** The test file that imports the handler or requests that pathname. Search `tests` for the handler name. `npm run typecheck`.

**Done.** The handler’s signature is unchanged. The test’s status codes and `code` strings are unchanged.

## After K19

Stop. Inline routes in `http.ts` are [wave 12](effect-migration-spike-wave12.md).
