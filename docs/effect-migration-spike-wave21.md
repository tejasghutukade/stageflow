---
layout: default
title: Effect migration spike, wave 21
---

# Effect migration spike, wave 21

Channel providers and the channel host, after the ledger. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

`CHANNEL_SEND_OUTCOME_UNKNOWN` is never retried. Do not use `Effect.retry` on a send that may have reached the provider. Secrets stay non-enumerable on `ResolvedConnection`. Errors carry codes, never response bodies or request URLs. `MAX_CHANNELS_PER_STAGE` stays enforced. After changing provider meta or `errorInfo.ts`, regenerate the console meta fixture with `npx tsx scripts/generate-channel-meta-fixture.ts` in the same change.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave21.md.
Do that package only.
```

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | U1 | `src/channels/host.ts` send path that calls the ledger | Wave 20 is in |
| 2 | U2 | One provider file under `src/channels/providers/`, starting with `slack.ts` | U1 |
| 3 | U3 | One provider file, next: `telegram.ts` | U2 |
| 4 | U4 | Remaining provider files, one per PR | U3 |
| 5 | U5 | `src/channels/service.ts` connection edits that already go through `ConnectionEdits.apply` | U4 |

### Shared change

**Owns.** That file.

**Change.** Network and secret lookups use `runEffect` / `Effect.tryPromise`. An unknown outcome stays `CHANNEL_SEND_OUTCOME_UNKNOWN` with `retryable: false`. Do not invent a new operation key inside the provider.

**Leave.** The ledger’s unknown-path rules. `connections.yaml` format.

**Verify.** The provider’s unit test and `tests/channels.ledger.test.ts`. `tests/channels.metaFixture.test.ts` if meta changed. `npm run typecheck`.

**Done.** The provider’s error codes are unchanged. An unknown send is not submitted twice.

## After U5

Stop. Remaining directories are [wave 22](effect-migration-spike-wave22.md).
