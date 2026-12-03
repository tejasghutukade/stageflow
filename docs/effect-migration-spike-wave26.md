---
layout: default
title: Effect migration spike, wave 26
---

# Effect migration spike, wave 26

Typed errors: `Data.TaggedError` and typed error channels. Waves 0–23 moved I/O behind `runEffect` and `*Service` ports, but every port error channel is plain `Error`. This wave gives the channel real types without changing what a caller sees. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

There is no wave 24 or wave 25 document. This wave does not migrate I/O. It changes error types and `_tag` fields only. Do not invent packages inside this file after Z9.

Architecture allowlists, `process.env`, and module-state rules still apply. Do not put Effect in `ui/`. Do not rewrite `src/runstore/sqlite/` beyond adding a tag to its two error classes. Do not change public types in `src/index.ts`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave26.md.
Do that package only.
```

## What Effect 4.2.0 provides

Checked against `node_modules/effect` 4.2.0 (`dist/Data.d.ts`, `dist/Effect.d.ts`, `dist/Schema.d.ts`, `dist/Cause.d.ts`) and by running small scripts.

| Name | Shape | Observed |
| --- | --- | --- |
| `Data.Error` | `new <A>(args: A) => Cause.YieldableError & Readonly<A>` | No `_tag`. A `message` field becomes `.message`. |
| `Data.TaggedError` | `(tag) => new <A>(args: A without _tag) => Cause.YieldableError & { readonly _tag: Tag } & Readonly<A>` | `instanceof Error` is true. `.name` is the tag. `_tag` and the other fields are own enumerable properties. `message` is not enumerable. The constructor takes one object, not `(message, code)`. |
| `Cause.YieldableError` | `interface extends Error, Pipeable, Inspectable` | `yield* error` fails the enclosing `Effect.gen`. |
| `Schema.TaggedError` | `Schema.TaggedError<Self>()(tag, fields)` | `Schema.TaggedError` and `Schema.Error` exist. `Schema.TaggedErrorClass` and `Schema.ErrorClass` do **not** exist in 4.2.0. Instances are `Error` with `_tag`. |
| `Effect.catchTag` | `(tag, f)` on `E extends { _tag: string }` | Matches on the `_tag` field only. A plain `class X extends Error` with a `_tag` field works at runtime and at type level. An untagged error is not caught and stays in the channel. |
| `Effect.catchTags` | handler table keyed by tag, optional fallback | Same matching rule. |
| `Effect.catch` | recover from any typed failure | v4 name for what v3 called `catchAll`. |
| Also present | `catchIf`, `catchCause`, `catchDefect`, `catchReason`, `catchReasons`, `mapError`, `orDie`, `flip`, `exit`, `result`, `tapError`, `sandbox` | `orDie` turns a typed failure into a defect. Do not use it to avoid typing a channel. |
| `Effect.tryPromise` without `catch` | error type is `Cause.UnknownError` | Repo code always passes `catch`. Keep that. |
| `Cause.squash` | `Cause<E> => unknown` | Returns the first typed failure value itself. `runEffect` already relies on this. |

Two facts drive the design.

1. `catchTag` needs only a readonly `_tag` string. A class does not have to extend `Data.TaggedError` to be catchable.
2. `Data.TaggedError` changes the class: base class, constructor signature, `.name`, enumerable keys. It cannot be applied to an existing `class X extends Error` without all of those changing.

## Survey

**Bridge.** `src/effect/runEffect.ts` runs `Effect.runPromiseExit` and throws `errorFromSquash(Cause.squash(cause))`. An `Error` is thrown as the same instance. A string becomes `new Error(string)`. Anything else becomes `new Error("Effect failed")`. `tests/effect.bridge.test.ts` pins the same-instance rule. It stays.

**Ports.** `src/runstore/runStoreEffect.ts` has about 47 methods typed `Effect.Effect<A, Error>`. Its `attempt` maps through `asStoreReadError`, which already passes `StoreOpenError` and `StoreSchemaError` through unchanged and wraps a non-`Error` in `new Error(String(cause))`. Other port modules with `Error` as the channel:

| Module | Error channel today |
| --- | --- |
| `src/agent/stagePortEffect.ts` | `Error` (3) |
| `src/models/modelAccessEffect.ts` | `Error` |
| `src/browser/browserRunnerEffect.ts` | `Error` |
| `src/evals/engine/engineEffect.ts` | `Error` |
| `src/runtime/triggerSourceEffect.ts` | `Error` (2) |
| `src/telemetry/sinkEffect.ts` | `Error` |
| `src/config/catalogSourceEffect.ts` | `CatalogSourceError` (4) |
| `src/secrets/secretSourceEffect.ts` | `SecretSourceError` (7) |
| `src/a2a/a2aEffect.ts`, `src/email/emailEffect.ts`, `src/git/gitEffect.ts`, `src/project/projectEffect.ts`, `src/functions/functionEffect.ts`, `src/identity/identityEffect.ts`, `src/operatorAgent/operatorEffect.ts`, `src/workshop/workshopEffect.ts` | `tryPromise` with `catch: (cause): Error => cause instanceof Error ? cause : new Error(String(cause))`, so the channel is `Error` |

The `cause instanceof Error ? cause : new Error(String(cause))` expression appears in about 88 files. It is the same helper written out each time.

**Codes.** `src/errors/codes.ts` holds `NETWORK_ERROR_CODES` (snake_case strings, shipped). Domain code unions live next to their classes: `ChannelErrorCode`, `StoreOpenErrorCode`, `HOSTED_ERROR_CODES`, `CatalogSourceErrorCode`. No `Data.TaggedError` or `Schema.TaggedError` exists in `src/` yet.

**Classes.** About 95 `class X extends Error` declarations in `src/`. Most set `this.name = "X"` and carry a public `code`. Examples: `HostedRuntimeError` (`src/hosted/errors.ts`), `StoreOpenError` and `StoreSchemaError` (`src/runstore/sqlite/`), `ChannelError` (`src/channels/errors.ts`), `DuplicateRetryRootError`, `RetryCoordinatorInactiveError`, `RetryRootWaitTimeoutError` (`src/runtime/runRetryCoordinator.ts`), `GitError`, `EmailError`, `MemoryError`, `ModelAccessError`, `SecretSourceError`, `CatalogSourceError`, `AgentError`, `FunctionError`, `A2aApplicationError`, `A2aManagementError`. Callers and tests use `instanceof`, `error.name`, `error.code`, and the message text.

## Decision

**Existing classes keep `extends Error`, name, code, message, and constructor. They gain a `_tag`.** Do not rebase them on `Data.TaggedError`.

| Question | Answer |
| --- | --- |
| Do tagged errors extend `Error`? | Yes. Every error in a typed channel is an `Error` subclass. |
| Does `instanceof` of the old class hold? | Yes. The old class stays the class. Subclasses of old classes (for example `extends A2aApplicationError`) keep working. |
| Is `.name` the same? | Yes. `.name` stays what the constructor sets today. The tag equals the class name. `Data.TaggedError` would set `.name` to the tag and is not used for old classes. |
| Is the constructor the same? | Yes. No call site changes. |
| How is `_tag` added? | A non-enumerable prototype property, set once by a helper (`defineErrorTag`, Z1). `Object.keys`, `JSON.stringify`, and `toEqual` on an error see no new key. A class declares `declare readonly _tag: "X"` so the type carries it. |
| Does `runEffect` still reject with the same instance? | Yes. `Cause.squash` returns the failure value. The bridge code does not change. Each package adds a test that `runEffect(...)` rejects `toBe` the original. |
| When is `Data.TaggedError` used? | Only for a **new** error class that has no legacy callers (for example the unknown-cause fallback). Its `message` field is passed explicitly. |
| When is `Schema.TaggedError` used? | Not in this wave. A schema-backed error is a later, separate decision, like `Schema` in [effect-migration.md](effect-migration.md). |

A port error channel becomes a union of the classes that port can already throw. The union is a type; the thrown values do not change. Where a port can fail with an untyped `Error` (a library throw, a non-`Error` rejection), the union includes `UntypedFailure`, a `Data.TaggedError("UntypedFailure")` subclass that sets `.name = "Error"` and keeps the original message. Today the bridge throws a plain `Error` with that message, so `.name`, `.message`, and `instanceof Error` match. The one difference is `constructor`, which no caller or test reads.

When a library throws an `Error` object (not a string), the fallback returns that same object and does not wrap it. `UntypedFailure` is only for a non-`Error` rejection. This keeps today’s `asStoreReadError` behavior.

`HTTP` status mapping, MCP `isError`, and CLI exit codes read `code`, `name`, or `instanceof`. All three stay. No mapping code changes in this wave.

## Packages

| Order | Package | Owns | Starts when |
| --- | --- | --- | --- |
| 1 | Z1 | Bridge and helper: `src/effect/errorTag.ts` (`defineErrorTag`, `UntypedFailure`, `toUntypedFailure`, `isTagged`), the shared `cause instanceof Error ? cause : new Error(String(cause))` expression replaced in the `*Effect.ts` modules only, and extra cases in `tests/effect.bridge.test.ts`. `runEffect.ts` itself does not change | Wave 23 is in |
| 2 | Z2 | `src/runstore/runStoreEffect.ts`. Tag `StoreOpenError` and `StoreSchemaError`. The channel becomes `StoreOpenError \| StoreSchemaError \| UntypedFailure`. `asStoreReadError` returns that union | Z1 |
| 3 | Z3 | `src/config/catalogSourceEffect.ts` and `src/secrets/secretSourceEffect.ts`. Tag `CatalogSourceError` and `SecretSourceError`. These two already have a class channel | Z2 |
| 4 | Z4 | `src/agent/stagePortEffect.ts` and `src/models/modelAccessEffect.ts`. Tag `ModelAccessError` and the stage-port errors the adapter throws | Z3 |
| 5 | Z5 | `src/browser/browserRunnerEffect.ts`, `src/evals/engine/engineEffect.ts`, `src/runtime/triggerSourceEffect.ts`, and `src/telemetry/sinkEffect.ts`. One module per PR | Z4 |
| 6 | Z6 | The eight `tryPromise` service modules: `a2aEffect.ts`, `emailEffect.ts`, `gitEffect.ts`, `projectEffect.ts`, `functionEffect.ts`, `identityEffect.ts`, `operatorEffect.ts`, `workshopEffect.ts`. Tag `A2aApplicationError`, `A2aManagementError`, `EmailError`, `GitError`, `FunctionError`, `ConsumerAccessError`, `WorkshopSessionStoreError`, `WorkshopBuildStoreError`. One module per PR | Z5 |
| 7 | Z7 | Domain errors in `src/runtime/` and `src/hosted/`: `HostedRuntimeError`, `PipelinePreflightError`, `InlinePipelineTooLargeError`, `QueuedRunActivationAborted`, `HostNotAcceptingError`, `DuplicateRetryRootError`, `RetryCoordinatorInactiveError`, `RetryRootWaitTimeoutError`, `RunRevisionMissingError`, `EnvelopeRefError`, `SecretUnavailableError`, `CredentialMaterialisationError`, `PipelineValidationError`. One file per PR | Z6 |
| 8 | Z8 | Domain errors in `src/channels/`, `src/agents/`, `src/config/`, and `src/artifacts/`: `ChannelError`, `AgentError`, `HostConfigError`, `CatalogPathError`, `EvalsWriteError`, `FileChangedError`, `StageMcpError`, `ArtifactPublishError`, `ArtifactQueryError`, `ArtifactContentError`. One directory per PR | Z7 |
| 9 | Z9 | The rest by directory: `src/evals/`, `src/browser/`, `src/memory/`, `src/engine/`, `src/telemetry/`, `src/archive/`, `src/runstore/` (`backup.ts`, `restore.ts`, `submission.ts`), `src/preflight/`, `src/server/`, `src/guide/`, `src/genui/`. One directory per PR. The worker lists the classes in the PR | Z8 |

After Z9, `grep -rn "Effect.Effect<[^>]*, Error>" src` returns only `UntypedFailure`-bearing unions and the explicit don't-convert list below.

### Shared change

**Owns.** The named file or directory.

**Change.** Add the tag to the existing class with `defineErrorTag(Class, "Name")` and `declare readonly _tag: "Name"`. Type the port’s error channel as the union of classes it can fail with, plus `UntypedFailure` where a library throw or non-`Error` rejection is possible. Call sites that catch by `instanceof` stay. A caller that already uses `catch (error)` plus `instanceof` may move to `Effect.catchTag` only inside an Effect-only function. A function that still returns a `Promise` keeps its `try`/`catch`. Each package adds one test per class it tags: `_tag` is present, not enumerable, `instanceof` holds, `name` and `message` are unchanged, and `runEffect(Effect.fail(error))` rejects with the same instance.

**Leave.** The class constructor, `name`, `code`, message text, and detail fields. HTTP status maps, MCP `isError` mapping, and CLI exit codes. `ui/`. `src/runstore/sqlite/` other than the two tagged classes. `src/index.ts` types, including `HostedRuntimeError` and `HOSTED_ERROR_CODES`. Telemetry registry.

**Verify.** The existing tests for that directory. `tests/effect.bridge.test.ts`. For Z2, `tests/runstore.*.test.ts` that open a bad store. For Z7, the hosted and retry tests that assert `HostedRuntimeError` and `DuplicateRetryRootError`. For Z8, `tests/channels.*.test.ts` and the channel meta fixture test. `npm run typecheck`. Architecture tests if the package touches an allowlisted adapter.

**Done.** The behavior tests for that ownership pass with no edited assertion. No test changed to match a new name, code, or message. No new allowlist row.

## Do not convert

- **Public error codes.** `src/errors/codes.ts` (`NETWORK_ERROR_CODES`), `HOSTED_ERROR_CODES`, `ChannelErrorCode`, `StoreOpenErrorCode`, `CatalogSourceErrorCode`, and `src/evals` finding codes stay strings in their present modules. Do not turn a code into a tag, or a tag into a code. Tags are internal. Codes are public and keep their values.
- **Error text that tests assert.** The message and `.name` of every class stay. `ChannelError` keeps message equal to its code. Do not move a message into a `Data.TaggedError` field.
- **Secrets.** An error carries a code and non-secret identifiers, never a provider response body, request URL, token, or secret. A new field on a tagged class must not hold one. `ChannelError` detail, `SecretSourceError`, `ProviderAuthError`, `McpOAuthError`, and `ModelAccessError` keep what they carry today. Do not add `cause` to them when the cause may hold a body or URL.
- **`Schema.TaggedError`.** Not used in this wave.
- **File-private errors.** `StageMcpGrantError`, `GuideUiError`, `UsageError`, `CliError`, `HostError`, `BodyError`, `BodyTooLargeError`, `StopReading`, `AccessParseError`, `ProgramBudgetExceeded`, `TelemetryRequestError`, `WebChatError`. These are file-private control-flow errors. They never appear in a port channel.
- **`FakeEngineError`.** Test double only.
- **`EngineError` duplicates.** `src/engine/errors.ts`, `src/evals/engine/promptfoo/errors.ts`, and the private one in `stageCaseRunner.ts` share a name and are not one class. Do not merge them. Tag each under a distinct tag only if a port channel names it.
- **`src/telemetry/`** `TelemetryValidationError` and `TelemetryConsentError` until a caller needs a channel type. Telemetry errors must not change runs.
- **`src/types/`**, `EnvelopeError`, and `src/logging/` redaction. The envelope contract stays.
- **`OwnerScopeError`.** `src/owner/ownerScope.ts` is not a spike.
- **`runEffect`'s string and unknown branches.** A string failure still becomes `new Error(string)`. An unknown failure still becomes `new Error("Effect failed")`.
- **Defects.** A thrown exception inside `Effect.sync` stays a defect. Do not wrap it in a tagged error.
- **Pi and Claude session mechanics** in `piAdapter.ts` and `claudeAdapter.ts`, including `StageSessionReconstructError`.
- **`orDie` to remove an error from a channel.** A package that cannot name the error leaves the channel as `Error`.

## After Z9

Re-read [effect-migration-remaining.md](effect-migration-remaining.md). Add a wave 26 row to its table and say that the port error channels are typed. If a class in `src/` still has no tag and appears in a port channel, add a wave 27 document. Do not start implementation from this file’s packages until the remaining list says the documents are complete.
