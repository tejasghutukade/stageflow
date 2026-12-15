# Embedding a Host

Added in Stageflow **0.73.34**.

`stageflow/host` starts a Host inside your own program, on stores and model access you supply. The Host serves the same things `sf ui` serves: the HTTP API, the operator console, `/mcp`, and the control-token and Host-header checks. Any store you leave out is the local one `sf ui` uses, so you can swap one store at a time and keep the console and CLI working.

The option names on this page are semver-stable from 0.73.34.

## Start a Host

```ts
import { createHost } from "stageflow/host";

const host = await createHost({
  stores: { run, runEvents, revisions, timers, inboundEvents },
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
| `blobs` | `BlobStore` that holds artifact content | Files under `$STAGEFLOW_HOME/artifacts` |
| `modelAccess` | `ModelAccess`, how the Host opens model runtimes | The local implementation, with credentials under `$STAGEFLOW_HOME` |
| `agent` | `StagePort` that runs stage attempts | The backend the project manifest selects, as `sf ui` does |
| `listen` | `{ host, port }` | `127.0.0.1` and port 3847. Port `0` picks a free port |
| `rootDir` | Project root that runs default to | The project that contains `cwd` |
| `cwd` | Where the Host resolves its Stageflow context | `process.cwd()` |
| `allowedHosts` | Host-header allow list | Read from the environment, as `sf ui` does |
| `controlTokens` | Bearer tokens the API and `/mcp` accept | Read from the environment and `$STAGEFLOW_HOME` |
| `uiDistDir` | Built console assets | The package's `dist/ui` |
| `env` | Environment the Host reads its configuration from. `SF_ENGINE` is always read from `process.env` | `process.env` |

The interfaces, their in-memory implementations and their conformance suites come from `stageflow/kernel` and `stageflow/conformance` ([Kernel interfaces](kernel-interfaces.md)). Test your own store against its suite before you pass it here.

The handle `createHost` returns has `url`, `mcpUrl`, `port`, `store` (the run store the Host serves) and `manager`.

## Stopping and restarting

`close()` stops serving, stops the timer driver and trigger sources, and stops the engine loops. It does not fail or cancel runs in flight, and it does not close stores you passed in: they belong to you. A run store the Host opened itself (no `stores.run`) is closed.

A Host started later on the same stores resumes the runs still marked running. A run on the next engine continues from its event log. A stage that had already finished does not run again; the stage that was running when the first Host stopped is opened again.

## Running on the next engine

With `SF_ENGINE=next`, the next engine reads and writes `stores.runEvents` and projects each event into `stores.run`. If you pass a `stores.run` that keeps no event log and no `stores.runEvents`, `createHost` throws `CreateHostError`.

An event store has to know which runs exist, as the SQLite one reads its `runs` table. To pair the in-memory stores, give `MemoryRunEventStore` the run store:

```ts
import {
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
  },
  blobs: new MemoryBlobStore(),
  listen: { port: 0 },
});
```

## What still uses disk

When every store is injected, the Host opens no SQLite database and writes nothing under `rootDir`. Some things still live outside the stores:

- Run workspaces, where stages read and write files: the run store's `getWorkspaceDir`.
- Host configuration, credentials, the control token, telemetry consent and the data directory lock under `$STAGEFLOW_HOME`. With an injected `stores.run` the Host takes no data directory lock, so you must not start two Hosts on the same stores.
- Browser sessions and profile locks, which are shared by every Host on the machine. A Host with an injected `stores.run` does not reclaim profile locks or close leftover browser sessions at start: it cannot see another Host's runs, so it would take a local Host's live session for an orphan. Only a Host on the local run store does that cleanup.
- Email trigger rules, which are kept in memory when `stores.run` is not SQLite, so they do not survive a restart.

Features that need the SQLite connection are off when `stores.run` is not SQLite: project agents, A2A and the artifact search index. Functions work on any run store: their definitions, revisions, pins and invocation history live in `stores.run.functions`.

## Limits

- One owner per Host. Multi-owner Hosts are [#257](https://github.com/tejasghutukade/stageflow/issues/257).
- Hosts in one process share where artifact content lives. A `createHost` whose `blobs` differs from a running Host's, including one that leaves `blobs` out while another passed one, throws `CreateHostError` until the other Host is closed. Hosts given the same `BlobStore` run side by side.
- `createHost` installs the same `SIGTERM` and `SIGINT` handling as `sf ui`, and removes it on `close()`.
