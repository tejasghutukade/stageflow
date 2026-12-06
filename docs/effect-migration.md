---
layout: default
title: Effect migration (contributors)
---

# Effect migration (contributors)

This is the working plan for adopting [Effect](https://effect.website/docs/v4/onboarding) inside Stageflow. It is for people and agents doing the migration. Operators do not need it. The published package, the CLI, the HTTP API, MCP, YAML, and the console keep their current behavior after every step.

Read this page before changing code toward Effect. The behavior rules in [AGENTS.md](../AGENTS.md) still win when they are stricter than an Effect default.

The docs below are Effect **v4**. Older posts and Effect 3 snippets use different APIs (`Context.Tag`, a separate `@effect/schema` package, different generator and layer helpers). Do not copy those into this repo. When a signature matters, open the v4 page linked in [Sources](#sources) and match it.

## What this migration is

Effect is one TypeScript library. A program is a value of the form:

```ts
Effect<Success, Error, Requirements>
```

| Parameter | Meaning |
| --- | --- |
| `Success` | What a successful run produces. `void` means there is no useful value. `never` means the effect does not finish with a value. |
| `Error` | Failures the caller is expected to handle. `never` means there is no typed failure. |
| `Requirements` | Services the effect needs from `Context` before it can run. `never` means it needs nothing. Extract these with `Effect.Success`, `Effect.Error`, and `Effect.Services`. |

An `Effect` does not run when you build it. `Effect.runPromise`, `Effect.runPromiseExit`, `Effect.runSync`, and `Effect.runFork` run it. In this repo, those calls belong at a boundary that is still Promise-shaped: a CLI command, an HTTP handler, an MCP tool, a stage worker, a test, or the public functions in `src/index.ts`.

Building blocks this plan actually uses, in the order a step should need them:

| Need | v4 API | Use it for |
| --- | --- | --- |
| Sequence work that looks like `async`/`await` | `Effect.gen` and `yield*` | Migrated function bodies. A failed `yield*` stops the rest of the generator. `tsconfig.json` already has `"target": "ES2022"`, which is enough. |
| Named, traced functions | `Effect.fn("name")` | Later, around stage and agent operations. Do not attach an exporter. |
| Success and typed failure | `Effect.succeed`, `Effect.fail` | Expected outcomes. Prefer `Data.TaggedError` once a call site is Effect-only. |
| Sync work that must not throw | `Effect.sync` | A thrown exception here is a **defect**, not a typed error. |
| Sync work that can throw | `Effect.try`, or `Effect.try({ try, catch })` | `catch` maps the throw into a typed error. If `catch` itself throws, that throw is a defect. |
| Async work that must not reject | `Effect.promise` | Only when rejection is a bug. |
| Async work that can reject | `Effect.tryPromise`, or `Effect.tryPromise({ try, catch })` | The bridge from today's `Promise` functions. A thunk that takes an `AbortSignal` is aborted when the effect is interrupted. A zero-argument thunk does not get a signal. |
| Callbacks | `Effect.callback` | Child-process and SDK callbacks, at the adapter that already owns that process. |
| Lazy / recursive effects | `Effect.suspend` | Circular construction only. Do not use it to hide a side effect that should be a layer. |
| Services | `Context.Service` | One key per existing port. `yield*` the class to get the implementation. |
| Wire an implementation | `Effect.provideService` or `Layer.succeed` | Tests and the first migration steps. |
| Build a service from other services | `Layer.effect`, `Layer.provide`, `Layer.merge`, `Layer.provideMerge` | Only after the implementation is an Effect. `Layer<Out, Error, In>`: `Out` is what it builds, `Error` is construction failure, `In` is what it still needs. |
| Resources | `Effect.acquireRelease`, then `Effect.scoped` | SQLite, HTTP server, browser profile, IMAP, MCP child. Finalizers run in reverse order of acquisition. Acquisition is uninterruptible. |
| Parallelism | `Effect.all` / `Effect.forEach` with `concurrency` | Default is **sequential**. A number caps parallelism. `"unbounded"` has no cap. |
| Retries | `Effect.retry` and `Schedule` | Typed failures only. Defects and interruptions are not retried. |
| Deadlines | `Effect.timeout` | Placed after `retry`, the deadline covers attempts and waits. Placed before `retry`, it covers one attempt. Timeout interrupts. |
| Run and inspect | `Effect.runPromiseExit` | Boundaries. `Exit` keeps typed failures as data. `runPromise` rejects with the raw error value, which may be a string. |
| Tests and time | `TestClock` from `effect/testing` | Fork the fiber, then `TestClock.adjust`. Provide `TestClock.layer()`. |

`Schema` (`import { Schema } from "effect"` or `import * as Schema from "effect/Schema"`) is a later, separate decision. It is not how the first steps move.

## Why the application stays up

Each step leaves every caller that has not moved still calling a `Promise` function or an existing interface. The Effect value is interpreted at the edge of the step, then thrown or returned in the shape that edge already uses.

```ts
import { Effect } from "effect"

export async function stillReturnsAPromise(input: Input): Promise<Output> {
  return Effect.runPromise(migrated(input).pipe(Effect.provide(stepLayer)))
}
```

Public functions stay on that Promise signature. `src/index.ts` exports `runPipeline`, `startPipeline`, `createHostedRuntime`, `createRunStore`, `StagePort`, `RunStore`, `HostedRuntimeError`, and `HOSTED_ERROR_CODES`. Those types stay free of `Effect` until a major release says otherwise. Embedders import this package as it is published today.

Inside a step, the only new dependency is the `effect` package on the root workspace. The console (`ui/`) does not take that dependency. The console bundle is budgeted (`npm run ui:budget`) and the redesign is React.

## Rules that apply on every step

These come from this repository. An Effect helper does not replace them.

**Ports stay the I/O boundary.** Feature code talks to SQLite, child processes, and the filesystem only through interfaces. `tests/architecture.boundaries.test.ts` allowlists the files that import `better-sqlite3`, `child_process`, or `fs` (`tests/architecture/boundaries.allowlist.json`). Effect v4 puts abstract `FileSystem` and `Path` in the `effect` package itself, and the Node implementation in `@effect/platform-node` (`NodeServices.layer`). There is no `@effect/platform` package in the v4 API index. Yielding `FileSystem` or providing `Path.layer` from a feature file is the same boundary violation as importing `fs`. A later step may wrap one existing adapter. That wrapper is the allowlisted file, and the PR says why. Do not add a file to the allowlist so an Effect example compiles.

**Host code does not write `process.env`.** `tests/architecture.processEnv.test.ts` allows Host-wide constants, stage worker flags, and values a library reads only from the environment. `ConfigProvider.fromEnv()` reads live `process.env` (and `import.meta.env`). Do not call it from Host code. Pass the value that the caller already resolved. If a later step uses `Config`, construct the provider with `{ env: snapshot }` from that already-captured record. `Config.withDefault` does not replace an invalid value, and an empty string counts as missing. `Config.Redacted` stringifies as `"<redacted>"`; `Redacted.value` is the only read of the secret, and it stays out of logs. Telemetry keeps reading `readTelemetryEnvSnapshot()` from `src/telemetry/installEnvSnapshot.ts`, not a live environment lookup. A Host spawned by the CLI still gets `childEnvWithOriginalTelemetryEnv`.

**No module-level services.** `tests/architecture.moduleState.test.ts` lists the module state that is allowed. Do not start a layer or a runtime at import time. The Host builds the layer, holds it, and passes it into the run. Tests build a layer per test. Methods on a `Context.Service` keep `Requirements` as `never`. Dependencies used to build the service belong on the `Layer`, not on every method. Do not `Effect.forkDetach` a stage, a browser session, or a child process. A detached fiber outlives the parent and skips the scope that would have released it. `Fiber.interrupt` waits until finalizers finish. That is the shutdown primitive, not `forkDetach`.

**One model runtime.** `src/models/modelAccess.ts` is the only way to open a Pi model runtime, and `src/models/localModelAccess.ts` is the only `ModelRuntime.create` call. An Effect service delegates to that. It does not open a second runtime.

**Secrets, codes, and logs.** Error messages that are already codes stay codes (`SecretSourceError`, channel errors, eval grader errors, hosted errors). A message never carries a secret, a filesystem path, a provider body, or a request URL. `Effect.log`, span attributes, and `Cause` pretty-printing go through the same scrub as the call site they replace (`redactString`, `scrubSecrets`). Do not log a `Cause` that might contain a tool result or an env value.

**Product telemetry stays on its registry.** Effect tracing and metrics are not wired to PostHog, the telemetry relay, or an OTLP exporter as part of this migration. Feature use still goes through `noteFeatureUsed`. The run store still does not import `src/telemetry/`. Agent observability stays on the path in [agent observability](agent-observability.md).

**Domain rules do not move.** Compaction, generative UI, channels, browser sessions, eval sessions, and the stage worker protocol keep the invariants in `AGENTS.md`. Effect retries must not resend a channel message that may have reached the provider. Browser stage env is still computed once per run and reused. Eval sessions stay hidden and the eval tool gate stays fail-closed. A leaked tool call still ends as `LEAKED_TOOL_CALL_ERROR`.

**Concurrency caps stay numeric.** Pass the existing cap as `concurrency`. Do not pass `"unbounded"` for stage launches, eval cases, trigger polls, or HTTP fan-out. Leaving the option off runs the work sequentially and will change throughput. The caps that exist today:

| Knob | Where |
| --- | --- |
| `STAGEFLOW_MAX_CONCURRENT_RUNS`, `STAGEFLOW_MAX_QUEUED` | `src/runtime/runManager.ts` |
| `STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN`, `STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES` | `src/runtime/stageConcurrency.ts` |
| in-flight set of stage promises | `src/runtime/pipelineScheduler.ts` |
| single-flight boolean | `src/runtime/scheduleSource.ts` |
| `FUNCTION_MAX_RUNNING`, `FUNCTION_MAX_WAITING` | `src/functions/executor.ts` |

Say which cap you passed in the PR. The scheduler's in-flight set is not replaced by `Effect.forEach` until phase 4's runtime path has shipped.

**Interruption has to reach the child.** `Effect.timeout` and fiber interruption abort an `AbortSignal` only when the `Effect.tryPromise` / `Effect.promise` thunk accepts that signal. Adapters that already take a signal (`src/runtime/stageMcpHost.ts`, stage workers, IMAP, browser teardown) must keep observing it. A wrapper that ignores the signal will leave a live child after the effect has timed out.

**Shutdown order stays.** Telemetry flushes after stage drain, bounded by `TELEMETRY_SHUTDOWN_TIMEOUT_MS`. Scope finalizers run in reverse acquisition order. When a shutdown path moves onto a `Scope`, the test that encodes today's order moves with it. The flush still cannot change an exit code.

**Tests stay hermetic.** No test calls a real model or the public network. Fakes (`FakeEngine`, fake telemetry sink, injected `BrowserRunner`, local HTTP fixtures) stay. A test layer wraps the fake. It does not open a new I/O path.

**One subsystem per change.** A PR converts one module's internals, keeps its public signature, and leaves callers alone. It does not also retune retries, change YAML, or rename an error code.

## What is already in place

Root `package.json`: `"type": "module"`, `"engines": { "node": ">=20" }`, TypeScript `^7.0.2`, Vitest `^4.1.10`, build `tsc` with `module` / `moduleResolution` `NodeNext`, `"strict": true`. `exactOptionalPropertyTypes` is off. Effect v4 asks for TypeScript 5.9 or newer and `strict`. `effect` `^4.2.0` is installed. Do not add `fp-ts` or `@effect/*` platform packages.

The console is a separate workspace on TypeScript `^5.9.0` (`moduleResolution: "bundler"`). It typechecks a few root modules through path aliases (`workshopCatalogFilenames`, `runStatusClock`, `guide/cardContract`, `functions/accessDeclaration`). An `Effect` type in one of those files is a console compile break. Leave them as plain TypeScript.

The runtime is already port-shaped. These interfaces are the service keys, in the order a later phase should wrap them:

| Port | Contract | Live adapter | Fake or other adapter |
| --- | --- | --- | --- |
| `TelemetrySink` | `src/telemetry/sink.ts` | `src/telemetry/posthogSink.ts` | `createFakeTelemetrySink` in `src/telemetry/fakeSink.ts` |
| `CatalogSource` | `src/config/catalogSource.ts` | `createFileCatalogSource` | tests pass a source |
| `SecretSource` | `src/secrets/secretSource.ts` | `src/secrets/fileSecretSource.ts` | tests inject a source |
| `ModelAccess` | `src/models/modelAccess.ts` | `src/models/localModelAccess.ts` | tests must not call a real model |
| `EvalEngine` | `src/evals/types.ts` | `src/evals/engine/promptfoo/` | `FakeEngine` |
| `TriggerSourcePort` | `src/runtime/triggerPort.ts` | `ScheduleSource`, `GithubPollSource`, `EmailSource` | tests |
| `BrowserRunner` | `src/browser/browserHost.ts` | local and container hosts | injected runner, per-test `socketRoot` |
| `StagePort` | `src/agent/port.ts` | `piAdapter.ts`, Claude adapter | `src/agent/fakeAgent.ts`, `tests/agent.port.contract.test.ts` |
| `RunStore` | `src/runstore/port.ts` | `SqliteRunStore` via `createRunStore` | the store interface |

`StagePort` and `RunStore` are the core. They move last. `src/index.ts` exports both. `McpToolDeps` (`src/mcp/deps.ts`) is a bag of those objects filled at Host bootstrap. It stays a bag. One Effect service with every field optional would hide which tool needs which dependency.

Request owner is `AsyncLocalStorage` in `src/owner/context.ts` (`runWithOwner` / `getRequestOwner`). That is a different mechanism from `Context.Service`. A service layer is built once for the Host. The owner of a single HTTP or MCP call still comes from the existing ALS (or from the `owner` argument functions already take). Do not replace `getRequestOwner()` with a service lookup.

Errors are thrown subclasses, on the order of a hundred under `src/`. The ones on the wire carry a stable `code` and are mapped by `instanceof` and that code, not by message text: `ChannelError`, `AgentError`, `FunctionError`, `CatalogSourceError`, `SecretSourceError`, `EvalRunError`, `GitError`, `PipelinePreflightError`, `HostedRuntimeError`. HTTP has no global error middleware. Each route in `src/server/*Routes.ts` (and the remaining dispatch in `src/server/http.ts`) catches and calls `json(res, status, body)`. MCP expected failures return `textResult(data, true)` from `src/mcp/toolResults.ts`. A boundary that starts throwing instead of returning `isError` changes the MCP contract.

There is no shared `Result` type. The closest is `LoadOutcome<T>` in `src/config/loadOutcome.ts`: `{ ok: true; value; issues? } | { ok: false; issues }`. `StageRunResult` and `StageHandleEvent` (`waiting_for_input` | `completed`) are the same idea at the stage boundary. Waiting and validation issues are data.

Two schema libraries are already in use. Zod (`^4.4.3`, about 50 `src` files) is the MCP tool input and several API bodies. TypeBox is the Pi and operator tool specs (`src/tools/`, `src/genui/tools.ts`). Catalog YAML is the loaders in `src/config/`, with fixtures in `tests/fixtures/` as the canonical documents. None of these move onto Effect `Schema` in this migration. `withToolDefaults` strips `$schema` from Zod's JSON Schema; a different schema library changes the published MCP tools.

## The bridge

New Effect code sits beside the current function. The current function becomes a one-line runner. Callers, tests, and `src/index.ts` keep importing the current name.

Shape for a leaf that already returns a `Promise`:

```ts
import { Data, Effect } from "effect"

export class ExampleFailed extends Data.TaggedError("ExampleFailed")<{
  readonly code: "EXAMPLE_FAILED"
}> {}

export const exampleEffect = (input: Input) =>
  Effect.gen(function* () {
    const value = yield* Effect.tryPromise({
      try: () => existingAsyncWork(input),
      catch: (cause) =>
        cause instanceof ExampleFailed
          ? cause
          : new ExampleFailed({ code: "EXAMPLE_FAILED" }),
    })
    return value
  })

export async function example(input: Input): Promise<Output> {
  return Effect.runPromise(exampleEffect(input))
}
```

Shape for a port, before any caller is an Effect. The interface stays. The layer is a view over an instance the Host already constructed:

```ts
import { Context, Effect, Layer } from "effect"
import type { SecretSource, SecretNamespace } from "../secrets/secretSource.js"
import type { OwnerScope } from "../owner/ownerScope.js"

export class SecretSourceService extends Context.Service<
  SecretSourceService,
  {
    readonly get: (
      owner: OwnerScope,
      ns: SecretNamespace,
      name: string,
    ) => Effect.Effect<string | undefined, import("../secrets/secretSource.js").SecretSourceError>
  }
>()("stageflow/SecretSource") {}

export const secretSourceFromInstance = (source: SecretSource) =>
  Layer.succeed(SecretSourceService, {
    get: (owner, ns, name) =>
      Effect.tryPromise({
        try: () => source.get(owner, ns, name),
        catch: (cause) =>
          cause instanceof SecretSourceError
            ? cause
            : new SecretSourceError("SECRET_STORAGE_FAILED"),
      }),
  })
```

Use a stable string id (`"stageflow/SecretSource"`). `Context.Service` uses that id so two copies of the class from a reload still resolve to one key.

`Layer.succeed` is enough while the live object is built by today's factories (`createRunStore`, the file secret source, `FakeEngine`). Move to `Layer.effect` and `Context.Service`'s `make` field when constructing the service needs other services. Name the live layer `SecretSourceLive` and the test layer `SecretSourceTest` when the implementation is no longer a wrapper. Those suffixes are a convention from the layers docs, not an API.

Provide the layer in the test or at the Host composition root:

```ts
const runnable = program.pipe(Effect.provide(secretSourceFromInstance(fake)))
await Effect.runPromise(runnable)
```

Do not store the layer or the built `Context` in a module variable.

### Mapping a result back to today's throw

`Exit` failure stores a `Cause`, not the error value. `Cause.squash` is what `Effect.runPromise` throws: the first typed `Fail`, otherwise the first defect, otherwise a generic interruption error. Squash is lossy when several fibers fail together. Parallel stage work should map each failure itself before the fibers are joined.

Where the surrounding code still uses `try/catch` and `instanceof`, fail with the existing `Error` subclass and squash at the edge. Squash then returns that same instance:

```ts
import { Cause, Effect, Exit } from "effect"

const exit = await Effect.runPromiseExit(program)
if (Exit.isFailure(exit)) {
  throw Cause.squash(exit.cause)
}
return exit.value
```

`runPromise` on `Effect.fail("code")` rejects with the string `"code"`, which breaks `instanceof`. The phase 0 helper uses `runPromiseExit` and `Cause.squash`, and its test covers three cases: an `Error` subclass comes back as the same instance, a string failure is not thrown as a bare string (wrap it in the existing error class before the edge), and an interruption does not become a successful result.

`Effect.result` is the other boundary tool. It moves a typed error into a `Result` and leaves defects and interruptions as fiber failures. Use it when the caller already returns a validation result rather than throwing. `Effect.option` drops the error value. Use it only when every typed failure means "absent".

`Effect.catch` handles every typed error. `Effect.catchTag("ExampleFailed", ...)` handles one tag. Neither handles defects or interruptions. `Effect.catchDefect` is for the boundary that must report a bug. `Effect.orDie` turns typed failures into defects. Use it only for a failure that means the process invariant is already broken. A catalog validation error, a missing secret, a gate wait, and a provider 4xx are typed failures, not defects.

### Tagged errors without a flag day

`Data.TaggedError("Name")<{ ... }>()` is constructed with one props object: `new ExampleFailed({ code: "EXAMPLE_FAILED" })`. Today's classes are constructed as `new SecretSourceError(code)` or `new PipelineValidationError(result)`. Replacing a constructor in every call site is its own breaking change even when the class name stays.

So:

1. A function that becomes an Effect may fail with a new tagged error internally.
2. The Promise wrapper translates that tag back into the existing class before returning.
3. When every caller of that class is an Effect, the class itself becomes the tagged error, in one PR, with the tests that match on `code` and `name` updated in that PR.
4. Public codes (`HOSTED_ERROR_CODES`, channel codes, eval finding codes, CLI exit codes) do not change in either PR.

`PipelineValidationError` carries a `ValidationResult`. A tagged replacement keeps that field. The message stays `"Pipeline validation failed"`.

## Phases

Each phase is shippable. The suite that already covers the touched surface is green before the next phase starts: `npm test`, `npm run typecheck`, and `npm run ui:test` when the console or its API types moved. UI tests stay quiet until phase 6.

### Phase 0 — install and a single bridge module

**Work**

- Add `effect` 4.x to the root `dependencies`, locked to the major the v4 docs describe. Do not add `@effect/platform-node`, `@effect/platform-bun`, `@effect/sql-*`, or `@effect/vitest`. Do not import `effect/cli`, `effect/sql`, `effect/rpc`, `FileSystem`, or `Path`. Those are later plans, and several are marked unstable in the v4 API index.
- Add `src/effect/` with the boundary helpers this guide standardizes: run-and-rethrow via `runPromiseExit`, and `tryPromise` catch helpers that preserve an existing `Error` subclass. No business logic.
- One unit test for the helper: an `Error` subclass round-trips as the same instance, a string `Effect.fail` is wrapped into an `Error` before it is thrown, and an interrupted effect rejects rather than resolving.

**Done when**

- `npm run typecheck` and `npm test` pass.
- `ui/package.json` does not depend on `effect`.
- No file outside `src/effect/` imports `effect`.
- The architecture allowlist is unchanged.

### Phase 1 — one leaf, still Promise at the door

Start with `LoadOutcome` and one pure loader that already returns it (`src/config/loadOutcome.ts` and a caller in `src/config/` that does not read the filesystem). The `{ ok }` union stays the exported type. Inside the function, typed failures become the same `LoadIssue` values the union already carries. `fileCatalogSource` stays the adapter and is not part of this step.

Do not start with `src/server/http.ts` (dispatch only, the routes are in `src/server/*Routes.ts`), `src/runtime/runManager.ts`, `SqliteRunStore`, `src/agent/piAdapter.ts`, or `src/genui/`. `Surface` in `src/genui/surface.ts` mentions a sqlite `Database` type, so a genui "port" is not a clean first service. Owner-scope checks and `PipelineValidationError` can follow `LoadOutcome`, one module each.

**Work**

- Rewrite the function body with `Effect.gen`.
- Keep the exported `LoadOutcome` (or the exported throw, for a later leaf).
- Map failures to the existing issue or error class in the wrapper.
- Existing tests call the exported function, not `runPromise`.

**Done when**

- The module's tests pass without a behavior change.
- CLI exit codes and JSON fixtures that touch this path are unchanged. Run the relevant `tests/cli.*.test.ts` if the leaf is on the `sf` path.

### Phase 2 — wrap one port

Order:

1. `TelemetrySink` (smallest port, abort and shutdown already explicit). The wrapper may not add an event, a property, or a retry. `src/runstore/` still does not import `src/telemetry/`.
2. `CatalogSource` (reads). `CatalogSourceError` already carries a path. Do not put that path into a log or a span.
3. `SecretSource` (codes only, values never in the error)
4. `ModelAccess` (still the only model-runtime opener)
5. `EvalEngine` (`FakeEngine` becomes the test layer). The engine still does not touch the store. `EvalRunManager` still persists through callbacks.
6. `TriggerSourcePort`
7. `BrowserRunner`

`StagePort` and `RunStore` wait until phase 4 has a caller that is actually an Effect. Wrapping them earlier adds a layer nobody provides.

**Work**

- Add the `Context.Service` and `Layer.succeed` wrapper next to the port. The interface and the adapter stay.
- Convert one consumer of that port to `yield*` the service. Provide the layer at that consumer's existing composition site, from the instance it already constructed.
- Other consumers keep the interface argument.

**Done when**

- The consumer's tests provide a layer built from the same fake they used before.
- A missing `provide` fails the typecheck (`Requirements` is not `never`). Do not silence that with a cast.
- Secret and model tests still assert the error code and still make no network call.

### Phase 3 — resources on one adapter

Pick one lifecycle that already has an explicit open and close. The SQLite store, the HTTP host, and the browser session are legal targets. Only the adapter file acquires the resource.

**Work**

- `Effect.acquireRelease` in that adapter, `Effect.scoped` at the owner that already calls open and close. The release function may take `(resource, exit)` when cleanup depends on whether the scope succeeded, failed, or was interrupted. Acquisition is uninterruptible, so a timeout during acquire waits until acquire finishes and then runs release. Putting `acquireRelease` inside a service `make` is what makes that layer scoped. There is no separate scoped flag on `Context.Service`.
- Finalizer order matches the current shutdown order. Write or extend the test that fails if telemetry flushes before stage drain, or if a browser socket directory is left behind (`tests/globalSetup.socketLeakGuard.ts` already fails leaked socket dirs).
- The allowlisted import stays in the adapter. Feature code receives the service.

**Done when**

- A failure halfway through startup still runs the release for everything that was acquired.
- Interrupting the scope closes the resource.
- Process exit codes are unchanged.

### Phase 4 — one runtime path

The first runtime path is a single operation in `src/runtime/` that already takes ports as arguments: a read-only inspection in `src/runread/`, or run startup preflight (`PipelinePreflightError` and neighbors in `src/runtime/pipelineRunner.ts`). The DAG scheduler (`src/runtime/pipelineScheduler.ts`) and `StagePort.openStage()` come after that path has been Effect-shaped for a release.

**Work**

- The operation is an `Effect` that requires the services wrapped in phase 2.
- Parallelism uses a cap from the table under [Rules that apply on every step](#rules-that-apply-on-every-step). Replacing `pipelineScheduler.ts`'s in-flight set is a later change inside this phase, with the same caps.
- Retries use `Schedule` only where the runtime already retries, and they create a new attempt rather than rewriting history. Waiting for a human (`waiting_for_input`, exit code `2`) is a typed outcome, not a failure to retry.
- The CLI, HTTP route, and MCP tool that call this operation each end in `runPromiseExit` and then the current response encoder.

**Done when**

- `tests/cli.*.test.ts` for that command match today's stdout and exit code (`0`, `1`, `2` for `sf run`; the host table in [CI](ci.md) for `sf ui` / `sf mcp`).
- A defect still surfaces as an unexpected failure. It is not swallowed by `Effect.retry` or `Effect.catch`.

### Phase 5 — the core ports

`RunStore` first, behind the existing interface, one method family at a time (read methods before writes). Then `StagePort`, one adapter method at a time (`next` / `deliverAnswer` / `close` stay the contract in `src/agent/port.ts`). Pi and Claude keep their different HITL mechanisms. The port contract tests stay the definition of done.

Do not replace `SqliteRunStore` with an Effect SQL library in this phase. That would be a new adapter, a new allowlist entry, and a separate plan.

### Phase 6 — console only if a shared type forces it

The console consumes HTTP JSON. It does not import `src/` Effect code. The four root modules it aliases (listed under [What is already in place](#what-is-already-in-place)) stay free of `Effect` types, because the console typechecks them with TypeScript 5.9. Move a type into Effect `Schema` only when a phase-1+ module's public JSON changes, and then keep the JSON bytes the same. If `effect` lands in `ui/`, `npm run ui:budget` is part of the PR. Prefer leaving it out.

### Explicitly later, each its own plan

| Idea | Why it waits |
| --- | --- |
| Effect `Schema` instead of Zod or TypeBox | Zod is the MCP and several API bodies. TypeBox is the Pi and operator tool specs. YAML findings stay on the config loaders. Each swap is public and moves fixtures, docs, and clients together. A `Schema.Struct` drops unknown keys unless `onExcessProperty` is `"error"`, and it returns only the first issue unless `errors` is set. Either default would change wire behavior. |
| `Config` from the environment | Default provider is `ConfigProvider.fromEnv()`, which reads live `process.env`. A future CLI-edge step passes `{ env: snapshot }` and uses `Config.Redacted` for secrets. See the host-env rule above. Reference: [Configuration](https://effect.website/docs/v4/configuration). |
| `effect/cli` | Unstable, and in the `effect` package rather than `@effect/cli`. `sf --json` and exit codes stay the contract. |
| `@effect/platform-node` (`NodeServices`, `FileSystem`) | Duplicates `src/server/` and the allowlisted spawn and filesystem sites. Abstract `FileSystem` and `Path` already in `effect` are the same restriction. |
| `@effect/sql-sqlite-node` or `effect/sql` | Unstable modules plus a driver package. A second `RunStore` adapter, not a rewrite of `SqliteRunStore`. |
| `@effect/opentelemetry` or any metrics export | Conflicts with the telemetry registry unless every attribute is already an approved property. `Effect.fn("name")` opens a span. Do not export those spans. |
| `@effect/vitest` | The v4 API index lists it, and `it.effect` is what installs the `TestClock` tracking scheduler. Vitest plus `runPromise` and `TestClock.layer()` is enough until a directory is fully Effect. `TestClock.make()` is not that scheduler. |

## Per-step checklist

Use this on every PR. A step is done when every line is true.

1. Callers that were not part of the step still typecheck against the old signature.
2. `src/index.ts` exports no `Effect` type.
3. The Promise or HTTP or MCP edge maps `Exit` to the existing error class, status, JSON body, and process exit code.
4. Typed domain failures use `Effect.fail`. Bugs use `Effect.die` or an uncaught throw, and nothing retries them. `Effect.promise` rejections and throws from `Effect.sync` are defects, so the bridge uses `Effect.tryPromise` with a `catch` that returns the existing error class. `Effect.catchTag` skips its handler when the same cause also contains a defect, and then turns the typed errors into defects. Boundaries inspect `Exit` and `Cause.squash` instead of `catchTag`.
5. `concurrency` is a number taken from the existing limit, or the work is deliberately sequential and the PR says so.
6. New `AbortSignal` parameters are passed into `tryPromise` thunks that accept the signal. Child teardown still runs.
7. No new import of `fs`, `child_process`, `better-sqlite3`, `@effect/platform-node`, `@effect/sql-*`, or of `FileSystem`, `Path`, `effect/cli`, `effect/sql`, or `effect/rpc` from `effect`.
8. No new `process.env` read or write in Host code.
9. No module-scope layer, runtime, or service instance.
10. Logs, spans, and error messages are scrubbed and contain no secret, path, provider body, or URL.
11. Telemetry events are unchanged unless the PR is a telemetry PR with a registry entry and a docs line.
12. The architecture tests and the module's existing tests pass. Tests that need time use `TestClock` (fork, then `adjust`) so they do not sleep on the wall clock.

## First PR

Phase 0 only.

1. Install `effect` 4.x at the repo root.
2. Add the boundary helper and its test under `src/effect/` and `tests/`.
3. Run `npm run typecheck` and `npm test`.
4. Confirm `git diff` does not touch `ui/`, `src/index.ts`, allowlists, YAML, or CLI output.

E0 through E17 are in [Effect migration spike](effect-migration-spike.md). Waves 7–28 are in their wave documents and are implemented; waves 24–28 leave the parked items listed in the inventory. The inventory is [Effect migration, remaining spikes](effect-migration-remaining.md). A new I/O module needs a wave 29 document before it is migrated.

## Sources

Pages this plan is written against:

- [Welcome / learning path](https://effect.website/docs/v4/onboarding)
- [The Effect type](https://effect.website/docs/v4/getting-started/the-effect-type)
- [Installation](https://effect.website/docs/v4/getting-started/installation) (TypeScript 5.9+, `strict`, ESM)
- [Creating effects](https://effect.website/docs/v4/getting-started/creating-effects) (`succeed`, `fail`, `sync`, `try`, `promise`, `tryPromise`, `callback`, `suspend`)
- [Using generators](https://effect.website/docs/v4/getting-started/using-generators)
- [Running effects](https://effect.website/docs/v4/getting-started/running-effects) (`runPromise` rejects with the raw error; `runSync` on async work throws `AsyncFiberError` and leaves the fiber running)
- [Cause](https://effect.website/docs/v4/data-types/cause) and [`Cause.squash`](https://effect.website/docs/v4/api/effect/Cause) (what the Promise edge throws)
- [Two error types](https://effect.website/docs/v4/error-management/two-error-types)
- [Expected errors](https://effect.website/docs/v4/error-management/expected-errors) (`Data.TaggedError`, `Effect.catch`, `Effect.catchTag`)
- [Unexpected errors](https://effect.website/docs/v4/error-management/unexpected-errors) (defects, `Effect.die`, `Effect.catchDefect`, `Effect.orDie`)
- [Retrying](https://effect.website/docs/v4/error-management/retrying)
- [Timing out](https://effect.website/docs/v4/error-management/timing-out) (`TimeoutError`, interrupt, uninterruptible regions delay the interrupt)
- [Schedule cookbook](https://effect.website/docs/v4/scheduling/cookbook) (`Schedule.exponential`, `Schedule.upTo`, timeout placed after retry)
- [Basic concurrency](https://effect.website/docs/v4/concurrency/basic-concurrency) (default sequential, numeric cap, `"unbounded"`)
- [Fibers](https://effect.website/docs/v4/concurrency/fibers) (`forkChild`, `forkDetach`, `Fiber.interrupt` waits for finalizers)
- [Scope](https://effect.website/docs/v4/resource-management/scope) (`acquireRelease`, reverse-order finalizers, `Effect.scoped`)
- [Configuration](https://effect.website/docs/v4/configuration) (`ConfigProvider.fromEnv`, `{ env }`, `Config.Redacted`)
- [Platform introduction](https://effect.website/docs/v4/platform/introduction) (`FileSystem` and `Path` ship in `effect`; Node is `@effect/platform-node`)
- [Services](https://effect.website/docs/v4/requirements-management/services) (`Context.Service`, `Effect.provideService`)
- [Layers](https://effect.website/docs/v4/requirements-management/layers) (`Layer<Out, Error, In>`, `Live` / `Test` names, `Layer.effect`, `Layer.provide`, `Layer.merge`, `Layer.provideMerge`)
- [Schema getting started](https://effect.website/docs/v4/schema/getting-started) (later; not phase 0)
- [TestClock](https://effect.website/docs/v4/testing/testclock)

The layer examples on the Effect site import `NodeFileSystem` from `@effect/platform-node`, and the platform introduction yields `Path.Path` from `effect`. Neither is a pattern for this repository. See [Rules that apply on every step](#rules-that-apply-on-every-step).
