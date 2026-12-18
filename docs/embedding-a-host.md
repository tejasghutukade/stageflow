# Embedding a Host

Added in Stageflow **0.73.34**.

`stageflow/host` starts a Host inside your own program, on stores and model access you supply. The Host serves the same things `sf ui` serves: the HTTP API, the operator console, `/mcp`, and the control-token and Host-header checks. Any store you leave out is the local one `sf ui` uses, so you can swap one store at a time and keep the console and CLI working.

The option names on this page are semver-stable from 0.73.34.

## Start a Host

```ts
import { createHost } from "stageflow/host";

const host = await createHost({
  stores: { run, runEvents, revisions, timers, inboundEvents, artifacts },
  blobs,
  modelAccess,
  listen: { host: "127.0.0.1", port: 3847 },
});

console.log(host.url, host.mcpUrl);
// ...
await host.close();
```

`createHost` resolves once the Host is listening and has resumed the runs it found in the stores.

## Options

| Option | What it is | When left out |
|--------|------------|---------------|
| `stores.run` | `RunStore`: runs, stages and attempts | SQLite at `$STAGEFLOW_HOME/state.db` |
| `stores.runEvents` | `RunEventStore`: the next engine's event log (`SF_ENGINE=next`) | The run store's own log. Only the SQLite store keeps one |
| `stores.revisions` | `RevisionStore`: pipeline and agent revisions that runs pin, and channels | The run store's `revisions` |
| `stores.timers` | `TimerStore`: schedule triggers, GitHub polls, agent schedules | SQLite, or in memory when `stores.run` is given |
| `stores.inboundEvents` | `InboundEventStore`: webhook and agent delivery dedupe | SQLite, or in memory when `stores.run` is given |
| `stores.artifacts` | `ArtifactStorePort`: artifact rows behind every artifact path: publish, list, versions, content, delete, refresh and origin approvals over the API and `/mcp`, what stages and agents publish, and run expiry of indexed artifacts. Content goes to `blobs` (since 0.73.42) | SQLite when `stores.run` is SQLite; otherwise in memory, and the Host logs `artifact.store_memory` once at start because those artifacts do not survive a restart |
| `blobs` | `BlobStore` that holds artifact content (namespace `artifacts`) and A2A artifact content (namespace `a2a-artifacts`). It must accept both namespaces (since 0.73.40) | Files under `$STAGEFLOW_HOME/artifacts` and `$STAGEFLOW_HOME/a2a-artifacts` |
| `modelAccess` | `ModelAccess`, how the Host and its stages open model runtimes. See [Model access](#model-access) | The local implementation, with credentials under `$STAGEFLOW_CREDENTIAL_HOME` |
| `agent` | `StagePort` that runs the stage attempts whose loop runs in the Host | The Pi stage port, on `modelAccess`. Claude stages and `cursor/...` models never use it: they run in the stage worker |
| `listen` | `{ host, port }` | `127.0.0.1` and port 3847. Port `0` picks a free port |
| `rootDir` | Project root that runs default to | The project that contains `cwd` |
| `cwd` | Where the Host resolves its Stageflow context | `process.cwd()` |
| `allowedHosts` | Host-header allow list | Read from the environment, as `sf ui` does |
| `controlTokens` | Bearer tokens the API and `/mcp` accept | Read from the environment and `$STAGEFLOW_HOME` |
| `uiDistDir` | Built console assets | The package's `dist/ui` |
| `resolveOwner` | Who owns each request and trigger. See [Several owners](#several-owners) | Every request belongs to the local owner |
| `env` | Environment the Host reads its configuration from. `SF_ENGINE` is always read from `process.env` | `process.env` |

The interfaces, their in-memory implementations and their conformance suites come from `stageflow/kernel` and `stageflow/conformance` ([Kernel interfaces](kernel-interfaces.md)). Test your own store against its suite before you pass it here.

The handle `createHost` returns has `url`, `mcpUrl`, `port`, `store` (the run store the Host serves) and `manager`.

## Model access

Provider credentials are read from `$STAGEFLOW_CREDENTIAL_HOME` (default `~/.stageflow`), not from `$STAGEFLOW_HOME`. A `modelAccess` you pass replaces them everywhere: the model catalog, provider auth, judges, the operator agent, and every Pi stage, including a stage that waited for an answer and then continues (since 0.73.41). Each stage call opens its runtime with `purpose: "stage"` and the run's owner.

If you pass your own `agent`, build it on the same model access, or its stages will use the local credentials:

```ts
import { createHost, createPiStagePort } from "stageflow/host";

const host = await createHost({ modelAccess, agent: createPiStagePort({ modelAccess }) });
```

## The stage worker

Claude stages (`agent: claude`), Cursor models (`cursor/...`) and every stage under the deprecated `STAGEFLOW_STAGE_EXECUTION=process` run in the stage worker, a child process that opens the SQLite store under `$STAGEFLOW_HOME` and the local credentials itself. It would not see your stores or your model access. So when you inject any store, `blobs` or `modelAccess` (since 0.73.41):

- `createHost` throws `CreateHostError` if `STAGEFLOW_STAGE_EXECUTION=process` is set, in `process.env` or in `env`.
- The Host reports `agent_backend:claude` and `model_provider:cursor` as unavailable (`reason: "not_configured"`), so a pipeline with a Claude or Cursor stage fails validation with `stage.capability_unavailable`, and a stage that reaches launch anyway fails with the same code. A pipeline that sets `agent: pi` under a manifest `agent: claude` runs its stages on the Pi port, on your model access.
- This is per process, not per Host: while any such Host runs, every Host in the process refuses Claude and Cursor stages, including one started with nothing injected. They are offered again once every such Host in the process is closed.

## Stopping and restarting

`close()` stops serving, stops the timer driver and trigger sources, and stops the engine loops. It does not fail or cancel runs in flight, and it does not close stores you passed in: they belong to you. A run store the Host opened itself (no `stores.run`) is closed.

A Host started later on the same stores resumes the runs still marked running. A run on the next engine continues from its event log. A stage that had already finished does not run again; the stage that was running when the first Host stopped is opened again.

## Running on the next engine

With `SF_ENGINE=next`, the next engine reads and writes `stores.runEvents` and projects each event into `stores.run`. If you pass a `stores.run` that keeps no event log and no `stores.runEvents`, `createHost` throws `CreateHostError`.

An event store has to know which runs exist, as the SQLite one reads its `runs` table. To pair the in-memory stores, give `MemoryRunEventStore` the run store:

```ts
import {
  MemoryArtifactStore,
  MemoryBlobStore,
  MemoryInboundEventStore,
  MemoryRunEventStore,
  MemoryRunStore,
  MemoryTimerStore,
} from "stageflow/kernel";
import { createHost } from "stageflow/host";

const run = new MemoryRunStore({ workspaceRoot: "/tmp/stageflow-runs" });
const host = await createHost({
  stores: {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    timers: new MemoryTimerStore(),
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
  },
  blobs: new MemoryBlobStore(),
  listen: { port: 0 },
});
```

## Several owners

One Host can run work for several owners at once. Give `createHost` a `resolveOwner` function; it returns the owner (`ownerScope(id)` from `stageflow/kernel`) or `undefined`:

```ts
import { createHost, type OwnerResolver } from "stageflow/host";
import { ownerScope } from "stageflow/kernel";

const resolveOwner: OwnerResolver = async ({ surface, request, triggerId }) => {
  if (surface === "system") return ownerScope("platform");
  if (surface === "trigger") return ownerOfTrigger(triggerId);
  const tenant = await tenantFor(request);
  return tenant === undefined ? undefined : ownerScope(tenant.id);
};

const host = await createHost({ stores, resolveOwner });
```

The Host calls it:

- for every API and `/mcp` request, with `surface` (`rest` or `mcp`), the control token's `callerId` and the `request`. Returning `undefined` refuses the request with `401 owner_required`;
- for every schedule and GitHub poll trigger fire, with `surface: "trigger"` and the `triggerId`;
- once at start, with `surface: "system"`, for Host-level work no request starts (startup recovery, retention sweeps, the Host's own timers). The Host does not start if this returns `undefined`.

A run keeps the owner that started it, and the scheduler, the next engine, timers and stage attempts read it from the run. An owner sees only their own runs: run lists, waiting gates, run stats and the overview leave out other owners' runs, and every API route under `/api/runs/<id>` and every MCP tool that takes a run id answers "not found" for another owner's run, as if it did not exist. Published artifacts and evals are kept per owner in their stores, and so are function revisions, pins and invocation history. Function files themselves are part of the shared catalog.

Every owner shares the catalog the Host serves, settings, triggers and retention (`gc`).

Credentials are not shared. Model access, channel connections, console MCP servers and the Cursor key are read as the owner of the run or request. The local implementations keep them under `$STAGEFLOW_CREDENTIAL_HOME` for the local owner only and refuse any other owner (`MODEL_ACCESS_OWNER_UNSUPPORTED`, `SECRET_OWNER_UNSUPPORTED`). For another owner's runs to call a model, give the Host a `modelAccess` that serves that owner. Channels and console MCP servers are not available to other owners yet.

How a platform authenticates a tenant and maps it to an owner is the resolver's job. The eval engine's callbacks skip the resolver: they carry their eval run's token, which names the owner.

## What still uses disk

When every store is injected, the Host opens no SQLite database and writes nothing under `rootDir`. Some things still live outside the stores:

- Run workspaces, where stages read and write files: the run store's `getWorkspaceDir`.
- Host configuration, the control token, telemetry consent and the data directory lock under `$STAGEFLOW_HOME`, and provider credentials under `$STAGEFLOW_CREDENTIAL_HOME` unless you pass `modelAccess`. With an injected `stores.run` the Host takes no data directory lock, so you must not start two Hosts on the same stores.
- Browser sessions and profile locks, which are shared by every Host on the machine. A Host with an injected `stores.run` does not reclaim profile locks or close leftover browser sessions at start: it cannot see another Host's runs, so it would take a local Host's live session for an orphan. Only a Host on the local run store does that cleanup.
- Email trigger rules, which are kept in memory when `stores.run` is not SQLite, so they do not survive a restart.

Features that need the SQLite connection are off when `stores.run` is not SQLite: project agents and the artifact search index. Artifacts, functions and A2A work on any run store: artifact rows live in `stores.artifacts` with their content in `blobs`; function definitions, revisions, pins and invocation history live in `stores.run.functions`, and A2A tasks, contexts, message tombstones and artifact rows in `stores.run.a2a`, with A2A artifact content in `blobs`.

## Limits

- Hosts in one process share where artifact content lives. A `createHost` whose `blobs` differs from a running Host's, including one that leaves `blobs` out while another passed one, throws `CreateHostError` until the other Host is closed. Hosts given the same `BlobStore` run side by side.
- A Host on injected stores, blobs or `modelAccess` turns off Claude and Cursor stages for every Host in the process. See [The stage worker](#the-stage-worker).
- `createHost` installs the same `SIGTERM` and `SIGINT` handling as `sf ui`, and removes it on `close()`.
