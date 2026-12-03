---
layout: default
title: Effect migration spike
---

# Effect migration spike

This is the work order for moving Stageflow onto Effect. The rules live in [Effect migration (contributors)](effect-migration.md). This page names the packages, the order, and what a package is finished when it has been migrated and checked.

One package is one change, handed to one worker. A package does not start until every id in its **After** line is already on the branch it starts from. Packages in the same wave touch different files and can run at the same time.

## How to hand a package off

Paste this, with the id filled in:

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike.md.
Do that package only. Do not start the next id.
Keep the exported function signatures and the error codes listed in the package.
When you are done, run the verify commands in the package and report what stayed the same.
```

A worker that finds a second package "easy to include" stops and leaves it. Overlap is how two workers break the same file.

## What never gets a package

These stay as they are for the whole spike. A package that needs to change one of them is scoped wrong.

- `src/index.ts` export types, including `assertRequiredEnvelope`, `StagePort`, `RunStore`, `runPipeline`, `createHostedRuntime`, and `HostedRuntimeError`
- CLI JSON and exit codes (`0` / `1` / `2` for `sf run`; host codes in [CI](ci.md))
- HTTP status and JSON bodies, MCP `isError` payloads, Zod tool inputs, TypeBox tool specs
- YAML fixtures, finding codes, and `src/config/legacyYaml.ts`
- `ui/`, and the four root modules the console typechecks: `workshopCatalogFilenames`, `runStatusClock`, `guide/cardContract`, `functions/accessDeclaration`
- `src/evals/stats.ts`, `src/evals/scoring.ts`, `src/evals/compare.ts` (the only places numbers are computed)
- `src/server/http.ts` and `src/runtime/runManager.ts` as a whole. Later packages may change one function they own, not the file.
- `src/agent/piAdapter.ts`, `SqliteRunStore` SQL, and `src/runstore/sqlite/`
- Product telemetry registry entries, consent, and anything that would emit a new event
- `owner/ownerScope.ts`. Hundreds of tests import `LOCAL_OWNER` from it. It is a wide blast radius for almost no Effect benefit.

## Waves

| Wave | Starts when | Packages | At the same time? |
| --- | --- | --- | --- |
| 0 | Now | E0 | No. Everything else waits on it. |
| 1 | E0 is in | E1, E2, E3 | Yes. Three different files. |
| 2 | E0 is in | E4, E5, E6, E7 | Yes. Four different ports. Can run beside wave 1. |
| 3 | The port package it consumes is in | E8, E9, E10 | Yes, once each one's **After** is in. |
| 4 | E4 and E11's pattern are in | E11, then E12 | E12 waits on E11. |
| 5 | E5, E6, and E13 | E13, E14 | E14 waits on E13. |
| 6 | E14 has been checked against CLI output | E15, E16, E17 | No. One at a time, in that order. |
| 7 | A runtime path is Effect from end to end | None scheduled | Open a new spike. Do not invent these packages early. |

Wave 7 is the scheduler, `StagePort`, HTTP route rewrites, and the console. They are real work, and they are not splittable until a smaller path has survived a release. The last section says what that follow-on spike has to cover.

## Package shape

Every package below is the same shape.

- **After.** Ids that must already be merged.
- **Owns.** The only files the change may edit, plus a new test file.
- **Change.** What becomes an Effect, and what the exported signature still is.
- **Leave.** The neighboring files that look related and are not this package.
- **Verify.** Commands from the repo root. The suite is the check that behavior held. Read the failures. A red test is not a reason to change an assertion unless the assertion was coupled to a stack trace.
- **Done.** What the worker reports back.

`npm run typecheck` is part of every verify line. It is not repeated on each package.

---

### E0 — Bridge

**After.** Nothing.

**Owns.** Root `package.json` / lockfile. New files under `src/effect/` and one `tests/effect.bridge.test.ts`. Nothing else.

**Change.** Install `effect` 4.x. Add the run-and-rethrow helper from the guide: `runPromiseExit`, then `Cause.squash`. An `Error` subclass comes back as the same instance. A string failure is wrapped in an `Error` before it is thrown. An interrupted effect rejects. No other module imports `effect`.

**Leave.** Every feature directory. `ui/`. Allowlists. `src/index.ts`.

**Verify.** `npm run typecheck` and `npx vitest run tests/effect.bridge.test.ts tests/architecture.boundaries.test.ts tests/architecture.processEnv.test.ts tests/architecture.moduleState.test.ts`

**Done.** `effect` is a root dependency. `ui/package.json` does not list it. The diff has no YAML, CLI output, or allowlist edits.

---

### E1 — Tool requirements

**After.** E0.

**Owns.** `src/config/toolRequires.ts`. `tests/config.requires.test.ts` only if a call still compiles. Do not change what the test expects.

**Change.** The function body that returns `LoadOutcome` becomes `Effect.gen`. The exported function still returns `LoadOutcome`, built through the E0 helper or a direct sync run if the effect cannot suspend. `loadSuccess` / `loadFailure` stay the values callers see. Issue `code` strings stay.

**Leave.** `loadOutcome.ts` (other packages still call it). `loadPipeline.ts`. Semver range behavior.

**Verify.** `npx vitest run tests/config.requires.test.ts`

**Done.** Callers of `toolRequires` still import a function that returns `LoadOutcome`. No new `Effect` type on the export.

---

### E2 — Clone Chain detection

**After.** E0.

**Owns.** `src/config/cloneChain.ts`.

**Change.** Same bridge as E1, for the pure detection and validation in this file. Returned issue codes stay. `clonable` / `clone_forks` stay rejected.

**Leave.** `src/runtime/pipelineScheduler.ts` and the `tests/runtime.cloneChain.*.test.ts` behavior. Those tests are the check, not the edit.

**Verify.** `npx vitest run tests/config.cloneChain.detect.test.ts tests/config.legacyCloneRejected.test.ts tests/runtime.cloneChain.sequential.test.ts`

**Done.** A pipeline that already passes `sf validate --strict` still passes. No fixture YAML edits.

---

### E3 — Envelope checks

**After.** E0.

**Owns.** `src/envelope/check.ts`.

**Change.** Internals may be an Effect. `assertRequiredEnvelope` and `isAdvancingEnvelope` stay the functions `src/index.ts` exports, still throwing `EnvelopeError` with the same messages. The E0 helper is how a typed failure becomes that throw.

**Leave.** `src/envelope/payloadSchema.ts`, `preEmitChecks.ts`, `functionVerification.ts`. `src/index.ts` re-export lines.

**Verify.** `npx vitest run tests/envelope.check.test.ts` if that file exists; otherwise the envelope tests matched by `npx vitest run tests/envelope`. Also `npx vitest run tests/cli.envelope.test.ts` when present. If a listed path does not exist, run the test files that import `assertRequiredEnvelope` and say which ones.

**Done.** `src/index.ts` is untouched. An invalid envelope still throws `EnvelopeError`.

---

### E4 — Telemetry sink

**After.** E0.

**Owns.** `src/telemetry/sink.ts` and a new `src/telemetry/sinkEffect.ts`. One existing test that already uses `createFakeTelemetrySink`, extended only to provide the layer.

**Change.** Add `Context.Service` and `Layer.succeed` over an existing `TelemetrySink` instance. `send` stays `(events, signal) => Promise<void>` on the interface. The Effect method uses `Effect.tryPromise` and passes the `AbortSignal` into the thunk. Wire one call inside `src/telemetry/emitter.ts` through the layer only if it can be done without changing consent, the queue, or shutdown. If that call site moves consent or flush order, stop and leave the layer unused except by the test.

**Leave.** `registry.ts`, `productEvents.ts`, `featureUsage.ts`, `posthogSink.ts`, `installEnvSnapshot.ts`. No new event, property, or retry. `src/runstore/` still does not import `src/telemetry/`.

**Verify.** `npx vitest run tests/telemetry.emitter.test.ts tests/telemetry.sink.test.ts tests/telemetry.registry.test.ts` and whichever of those paths exist. The network guard tests must stay green.

**Done.** A fake sink still records one batch and still aborts when the signal aborts. Nothing new is sent.

---

### E5 — Secret source

**After.** E0.

**Owns.** `src/secrets/secretSource.ts` only for a new sibling `src/secrets/secretSourceEffect.ts`. Do not edit the `SecretSource` interface or `SecretSourceError`.

**Change.** Layer over an existing `SecretSource`. `get` / `has` / `list` / `set` / `delete` / `setMany` on the interface stay `Promise`. The Effect methods map rejection to `SecretSourceError` and never put a secret value, path, or message body on the error. Convert one in-repo caller that already takes a `SecretSource` argument. Other callers keep the argument.

**Leave.** `fileSecretSource.ts` disk format. `connections.yaml` write path. Channel providers.

**Verify.** `npx vitest run tests/secrets.fileSecretSource.test.ts` plus the test for the one caller you converted.

**Done.** Error `code` is still one of `SECRET_OWNER_UNSUPPORTED`, `SECRET_INVALID_INPUT`, `SECRET_STORAGE_FAILED`, `SECRET_RESOURCE_LIMIT`. The message is still the code.

---

### E6 — Catalog source

**After.** E0.

**Owns.** New `src/config/catalogSourceEffect.ts`. One caller in `src/config/` that already takes a `CatalogSource` and does not write files.

**Change.** Layer over `readText` / `exists` / `list`. `CatalogSourceError` stays constructed as `new CatalogSourceError(code, path)`. The path stays on the error object and stays out of logs and spans. `catalogPath()` still throws.

**Leave.** `fileCatalogSource.ts`, `loadPipeline.ts`, `legacyYaml.ts`, YAML fixtures.

**Verify.** `npx vitest run tests/config.catalogSource.test.ts` or the closest `tests/config.catalog*.test.ts`, plus the caller's test.

**Done.** Codes stay `CATALOG_NOT_FOUND`, `CATALOG_PATH_INVALID`, `CATALOG_PATH_OUTSIDE_ROOT`, `CATALOG_READ_FAILED`.

---

### E7 — Eval engine

**After.** E0.

**Owns.** New `src/evals/engine/engineEffect.ts`. `FakeEngine` stays the class it is.

**Change.** `EvalEngine` as a service, test layer built from a `FakeEngine`. One eval-internal caller. The engine still does not touch the run store. `EvalRunManager` still persists through callbacks. Run-token, judge key, and provider body stay out of errors and logs.

**Leave.** `src/evals/engine/promptfoo/**` except a type import if the interface lives there. `stats.ts`, `scoring.ts`, `compare.ts`. Agent eval session hiding. `examples/evals/support-sample.*`.

**Verify.** `npx vitest run tests/evals.fakeEngine.test.ts tests/evals.manager.test.ts` and the nearest existing FakeEngine tests. No smoke test, no network.

**Done.** A scripted fake failure still surfaces as `FakeEngineError` with code `EVAL_ENGINE_ERROR`. Cost cap and cancel behavior of the manager are unchanged.

---

### E8 — Model access

**After.** E5. Same layer style, so the secret-source package has settled the file layout.

**Owns.** New `src/models/modelAccessEffect.ts`. `localModelAccess.ts` stays the only `ModelRuntime.create`.

**Change.** Service over `ModelAccess.openModelRuntime`. One caller. `ModelAccessError` code stays `MODEL_ACCESS_OWNER_UNSUPPORTED`.

**Leave.** Pi settings, compaction, provider auth storage.

**Verify.** The existing model-access tests under `tests/models*.test.ts` or `tests/agent.model*.test.ts`. No real model call.

**Done.** Opening a runtime still goes through `localModelAccess.ts`.

---

### E9 — Trigger sources

**After.** E4. The sink package has proved a `start`/`stop` style object can sit behind a layer without moving lifecycle.

**Owns.** New `src/runtime/triggerSourceEffect.ts`. The `TriggerSourcePort` interface stays.

**Change.** Layer over an existing port instance. Do not rewrite `scheduleSource.ts`, `githubPollSource.ts`, or `emailSource.ts`. One unit test provides a fake port and checks `start` and `stop` are invoked once. No IMAP, no GitHub HTTP.

**Leave.** Cron catch-up rules, ETag cursor, UID watermark, reconnect backoff.

**Verify.** `npx vitest run tests/runtime.triggerRunner.test.ts tests/runtime.scheduleSource.test.ts` and the nearest github-poll and email-source tests, so the untouched adapters still pass.

**Done.** `start` and `stop` still exist on the class adapters. The layer is a view, not a second scheduler.

---

### E10 — Browser runner

**After.** E0.

**Owns.** New `src/browser/browserRunnerEffect.ts`.

**Change.** Service over the injected `BrowserRunner` function. One test with a fake runner and a private `socketRoot`. The stage browser env is still computed once, persisted, and reused. No `agent-browser` binary.

**Leave.** `browserTeardown.ts`, docker orchestrator, login handoff, `STAGEFLOW_BROWSER_SMOKE`.

**Verify.** `npx vitest run tests/browser.host.test.ts` or the nearest `tests/browser.*.test.ts` that injects a runner. The socket leak guard stays in the vitest global setup.

**Done.** A test does not leave a socket directory. YAML still has no browser path and no scope.

---

### E11 — Telemetry shutdown scope

**After.** E4.

**Owns.** `src/telemetry/emitter.ts` shutdown path only.

**Change.** The in-memory queue's flush-and-uninstall becomes `Effect.acquireRelease` or a scoped finalizer at the Host call that already shuts telemetry down. Flush still happens after stage drain, still bounded by `TELEMETRY_SHUTDOWN_TIMEOUT_MS` (3s), still drops on failure, still cannot change an exit code. Finalizer order matches today's order. Prove it with the existing shutdown test, not a new sleep.

**Leave.** Consent file format. Registry. The relay allowlist.

**Verify.** `npx vitest run tests/telemetry.emitter.test.ts tests/server.shutdown.test.ts`

**Done.** Turning consent off still clears the queue. A hung send still loses to the timeout, and the process exit code is the one the host already chose.

---

### E12 — Browser session scope

**After.** E10 and E11. E11 is the small scope. This is the first session-shaped one.

**Owns.** The browser host open/close path that already starts and stops a session. Name the file in the PR. One owner.

**Change.** `acquireRelease` around the session the host already opens. Release runs on failure and on interrupt. Env is still the persisted byte string, not recomputed on retry. Scope finalizers run in an order the existing teardown test accepts.

**Leave.** A second host implementation. Do not convert local and container hosts in one change.

**Verify.** The browser tests for that host, plus a failure-during-start case if one already exists. Do not add a real Chrome test.

**Done.** `tests/globalSetup.socketLeakGuard.ts` is clean. The stage env bytes for two attempts in one run still match.

---

### E13 — Run inspection

**After.** E6.

**Owns.** One file in `src/runread/`: `readArtifact.ts` or `waitingGates.ts`. Not `waitRun.ts` (it loops until a timeout).

**Change.** The function body is an Effect that reads through the existing `RunStore` argument, wrapped with a local layer if E6's catalog layer is the wrong port. `RunStore` itself is not a service yet. Call `tryPromise` per store method you touch. The exported function stays a `Promise` of today's type. Waiting gates stay a list, not an error.

**Leave.** `src/runstore/**`. Scheduler. CLI formatting.

**Verify.** The `tests/runread*.test.ts` or server tests that cover that function. Add none that change JSON.

**Done.** MCP, HTTP, and CLI still share this function. A missing artifact still returns today's error code.

---

### E14 — Run preflight

**After.** E13, E5, E6.

**Owns.** The preflight function in `src/runtime/pipelineRunner.ts` that throws `PipelinePreflightError`. Not `runPipeline` / `startPipeline` as a whole.

**Change.** Preflight is an Effect. `PipelinePreflightError` and `toNetworkBody()` stay the boundary. `waiting_for_input` is not a preflight failure. No new retry.

**Leave.** `pipelineScheduler.ts`, stage launch, `src/cli/runOutput.ts`.

**Verify.** `npx vitest run tests/cli.run.validationGate.test.ts tests/runtime.pipelineRunner.test.ts` and the closest existing files. `sf run` exit codes in those tests stay `0`, `1`, and `2`.

**Done.** A validation failure is still HTTP 400 with today's body, and CLI start failure is still exit `1` with today's JSON.

---

### E15 — Run store reads

**After.** E14. This is the first time the store port itself grows a layer, and only because a runtime path now has a reason to require it.

**Owns.** New `src/runstore/runStoreEffect.ts`. Read methods only: the ones `readArtifact` / `waitingGates` / preflight actually call. Add those call sites to the layer. Writes stay `Promise` methods on `SqliteRunStore`.

**Change.** `Layer.succeed` over an existing `RunStore` from `createRunStore`. No SQL edits. No `better-sqlite3` import in the new file.

**Leave.** `src/runstore/sqlite/**`. Migrations. `onRunTerminal`.

**Verify.** `npx vitest run tests/runstore.sqlite.test.ts` or the closest store tests, plus the E13 and E14 tests.

**Done.** Store error classes (`StoreOpenError`, `StoreSchemaError`) are unchanged. The run store still does not import telemetry.

---

### E16 — Stage port, one method

**After.** E15.

**Owns.** New `src/agent/stagePortEffect.ts`. One method on `StagePort` (`close` is the smallest; do not start with `openStage`).

**Change.** The method is an Effect. `StageHandle` events `waiting_for_input` and `completed` stay data. `StageRunResult`'s `{ ok: false }` stays a result, not a defect. Pi and Claude adapters stay. The contract test is the definition of the method.

**Leave.** The other methods. HITL resume mechanics. `fakeAgent.ts` filesystem layout, except constructing it into the test layer.

**Verify.** `npx vitest run tests/agent.port.contract.test.ts` and the fake-agent test closest to the method.

**Done.** Both adapters still satisfy the same `StageHandle` contract. No model call.

---

### E17 — One CLI command edge

**After.** E14 and E16, and only for a command whose callee is already an Effect.

**Owns.** The single function in `src/cli/` that prints that command's JSON and returns the exit code. Likely `src/cli/runOutput.ts` only if preflight is the failure it already maps. Do not re-parse argv.

**Change.** `runPromiseExit` at that function. Map `Exit` to the existing exit code and the existing stdout document. Stderr warnings stay off stdout.

**Leave.** `src/cli.ts` process.env writes. Other commands. MCP and HTTP, unless they call the same preflight helper and already share its tests. If they do, map `Exit` in those two call sites only, with no status-code change.

**Verify.** `npx vitest run tests/cli.run.json.test.ts tests/cli.run.validationGate.test.ts tests/mcp.startRunParity.test.ts`

**Done.** The three clients still agree. Exit codes and JSON keys are unchanged.

---

## Follow-on spike

E17 is in. The next packages are [Effect migration spike, wave 7](effect-migration-spike-wave7.md). Do not add packages to this file.
