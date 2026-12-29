---
layout: default
title: Cli Reference
---

# CLI reference

The `sf` and `stageflow` binaries expose the same commands. Run `sf --help` for the command index and `sf <command> --help` for one command's usage (data directory `~/.stageflow/`).

## Storage locations

| Path | Purpose |
|------|---------|
| `$STAGEFLOW_HOME` (default `~/.stageflow/`) | Global durable root — SQLite run store (`state.db`, including the projects registry), run workspaces (`runs/`), global `settings.json`, `service.log`, Workshop builds (`workshop/builds/`) and chat sessions (`workshop/sessions/`) |
| Operator auth file | `<credential-root>/agent/auth.json`. `STAGEFLOW_CREDENTIAL_HOME` sets the root to a directory. When it is unset, the root is the host user's `~/.stageflow` (`~/.stageflow/agent/auth.json`). `models.json` sits beside that file. The Cursor key file is `<credential-root>/agent/cursor-api-key`. |
| `<git-root>/.stageflow/settings.json` | Per-project settings (`maxConcurrent`, `credentialSource`) when run from inside a git repo; not the run store |

Override the durable root with `STAGEFLOW_HOME`. A job-local or Docker data directory is its own operator when `STAGEFLOW_CREDENTIAL_HOME` is set to that directory. Docker and the release and publish workflows set the override. [`scripts/start-ui-local.sh`](../scripts/start-ui-local.sh) leaves it unset, so that server shares the machine operator store. When an existing login lives under a non-default data directory, set `STAGEFLOW_CREDENTIAL_HOME` to that directory. See [Data directory](data-directory.md) for the full tree (keep vs disposable), image user, and version support.

Store backend: `SF_STORE=sqlite` only; `SF_STORE=disk` is rejected. If SQLite has no runs yet, a disk-era nested `runs` tree may be imported; if a project `.stageflow` is missing and `.software-factory` exists, the next project-settings open renames it.

## Global

```bash
sf --version
sf -V
sf --help
```

`sf --version` and `sf -V` print the npm package version on stdout and exit `0`. They do not open a catalog, run store, or git root.

## `sf init`

Scaffold a new Stageflow project at the git root (or current directory when not in git).

```bash
sf init
```

Creates (skipping files that already exist):

| File | Purpose |
|------|---------|
| `stageflow.yaml` | Manifest with `pipelines/`, `tasks/`, and `workshop` scan roots |
| `pipelines/hello.pipeline.yaml` | Inline single-stage pipeline |
| `tasks/hello.task.yaml` | Sample task |

Also ensures the durable root (`$STAGEFLOW_HOME`, default `~/.stageflow/`) exists for global config.

## `sf run`

Run a pipeline against a task file.

```bash
sf run --task <path> --pipeline <path> [--checkout <path>] [--repository <owner/repo>] [--ref <ref>] [--json] [--include stages] [--skip-gates] [--git-sha <sha>] [--ci-pr-url <url>] [--ci-job-url <url>] [--operator-cwd <path>] [--operator-agent-dir <path>]
```

| Flag | Description |
|------|-------------|
| `--task` | Path to a task YAML file (required) |
| `--pipeline` | Filesystem path to a pipeline YAML file (required) |
| `--checkout` | Override task `checkout` with a working tree path (conflicts with `--repository` / task `repository`) |
| `--repository` | Override task `repository` (`owner/repo` GitHub form) for a Host-owned worktree binding |
| `--ref` | Override task `ref` (branch, tag, or SHA); required when binding by repository |
| `--json` | Print one JSON document to stdout |
| `--include stages` | With `--json`, append `stages[]` run projection (requires `--json`) |
| `--skip-gates` | Fail the stage instead of waiting on HITL (see [HITL](hitl.md)) |
| `--git-sha` | Record git SHA on the run (CI identity) |
| `--ci-pr-url` | Record PR URL on the run |
| `--ci-job-url` | Record CI job URL on the run |
| `--operator-cwd` | Accepted for compatibility but has **no effect** on `sf run` — see note below |
| `--operator-agent-dir` | Accepted for compatibility but has **no effect** on `sf run` — see note below |

`sf run` is an HTTP client of the shared global Stageflow service (started/reused across invocations, see [`sf ui`](#sf-ui) / [`sf mcp`](#sf-mcp)); it no longer constructs a per-invocation `RunManager`, so `--operator-cwd`/`--operator-agent-dir` can't be threaded through per call. Passing either flag prints a warning and is otherwise a no-op. Set `STAGEFLOW_OPERATOR_CWD` / `STAGEFLOW_OPERATOR_AGENT_DIR` in the environment **before that service first starts** instead — the operator catalog used for skill resolution is fixed once, at daemon start. See [CI: Skills in CI](ci.md#skills-in-ci).

**Contrast:** `STAGEFLOW_OPERATOR_CWD` is skills/operator checkout resolution only. Catalog browse and MCP `project_root` use **seeded ∪ registered** roots (each with its own `stageflow.yaml`) — not the operator cwd. See [MCP — Skills cwd vs catalog project_root](mcp.md#skills-cwd-vs-catalog-project_root) and [Data directory](data-directory.md).

**Project identity.** Pipeline/task paths resolve from the CLI cwd (relative or absolute local paths). Before `start_run`, the CLI ensure-registers that resolved project folder with the Host (`POST /api/projects` on trusted loopback), then sends catalog-relative paths plus `project_root` for that folder. Host boot cwd does not define the run's project. Remote MCP/HTTP callers cannot ensure arbitrary paths — they may only use already-registered or seeded roots. See [MCP — catalog roots](mcp.md#catalog-roots-and-project_root) and [Data directory](data-directory.md).

Without `--json`, a blocking `sf run` prints `Run <runId>` as soon as the run is accepted, then draws the pipeline as a timeline. Finished stages stay on the rail with a one-line result and how long they took. The running stage stays open on the line under its name (`calling bash`, `thinking`, `starting`). A stage parked for a person shows that question on the line under its name, and its clock stops when the question is asked. Stages that have not started yet sit at the bottom as `waiting`. A failure keeps its reason on the next line, and later stages are marked skipped. On a terminal the block redraws in place. Color follows the terminal: set `NO_COLOR` to turn it off, or `FORCE_COLOR` to turn it on. The markers stay either way.

On a terminal, `sf run` asks at the gate and then continues the same command. A confirm gate, and an artifact gate, offer `1  accept` and `2  reject` (`accept` and `reject` also work). An artifact gate prints each file path above that choice. A free-text gate reads one line. A multi-question gate asks each part in order. After the choice, that stage's line changes to `accepted` or `rejected` and the timeline keeps updating while the rest of the run finishes. Cancel leaves the run parked. `--json`, and a run that is not on a terminal, do not ask.

When the run finishes, the same id is printed again with `sf runs show --run <runId>`, the console URL for that run, and the run folder. A run still waiting on a person also prints the question and `sf runs answer --run <runId> --stage <stage>`. A feedback-loop decision prints `sf runs feedback-decide` instead, including `--loop` when the loop has an id. A run that failed on a stage also prints `sf runs retry --run <runId> --stage <stage>`. Cost is printed when the run reported one. `--json` does not print this view. The completion document already includes `runId` and `runDir`.

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | Pipeline succeeded |
| `1` | Failed (stage error, validation error, cancelled, busy start, insufficient disk, or `--skip-gates` on HITL) |
| `2` | Pipeline waiting on operator input |

**JSON outcomes** (`--json`):

| `outcome` | `ok` | `runId` | exit |
|-----------|------|---------|------|
| `succeeded` | `true` | present | `0` |
| `failed` | `false` | present (omit if start never created a run) | `1` |
| `cancelled` | `false` | present | `1` |
| `waiting` | `false` | present | `2` |
| `busy` | `false` | omit | `1` |

Busy codes: `busy_capacity` (admission queue full — active-slot exhaustion queues instead), `busy_checkout` (same checkout leased; never queued). Disk floor miss is `outcome: "failed"` with `code: "insufficient_disk"` (not busy). When slots are full but the queue has room, start succeeds; blocking `sf run` may print `queued at position N` on stderr before waiting for terminal. See [CI / headless](ci.md#json-stdout).

Cancel signals stage workers via process-group kill (SIGTERM, then SIGKILL escalation) so agent grandchildren are included. Until Slot 5 auth, destructive Host verbs rely on `isMutatingApi` loopback gating and local bind only.

**Ctrl+C on `sf run`** exits `130` and leaves the run going on the Host. It does not cancel it; stop it with `sf runs cancel --run <runId> --reason <text>`. Unlike `sf run`, `sf eval run` (Ctrl+C cancels the eval run) and `sf runs wait` (Ctrl+C stops the wait only, exit `130`) handle SIGINT as documented on their own pages. `sf run --json` without `--task` or `--pipeline` prints `{ "error": "Missing --task and/or --pipeline" }` and exits `1`.

Validation failure during `sf run --json` prints **validate-shaped** JSON (`ok`, `scope`, `checks`, `findings`…) with **no** `outcome` / `runId` (exit `1`). Start-run pairing warnings (for example `pipeline.model_applies`) appear as optional `findings[]` on the completion document (`file` remapped from `path`) and do not change `ok` / `outcome` / exit codes. Omitted `task.input` is `{}` against entry `io.input.schema`; mismatch is `task.invalid_shape` and fails start-run. See [CI / headless](ci.md#json-stdout).

Example:

```bash
sf run --task tests/fixtures/tasks/sample.task.yaml --pipeline tests/fixtures/pipelines/single.pipeline.yaml --json
```

With stage projections (CI / post-run extraction):

```bash
sf run --task examples/hello-world/my-task.task.yaml \
  --pipeline examples/hello-world/hello.pipeline.yaml \
  --json --include stages > sf-run.json
```

Each `stages[]` item is a `StageProjection` (snake_case): `stage_id`, `status`, `envelope`, `artifacts`, and optional `last_at`, `pending_prompt`. When a stage published artifacts during the run, the item also has `published_artifacts`: an array of `{ key, version, kind, title }`. The field is absent when that stage published nothing, including every stage that did not opt in with `artifacts.publish: true`. `sf runs show --json` uses the same addition on each stage. Exit codes are unchanged. That `--include stages` schema is otherwise unchanged for diamond runs — it does not add `pipeline_track` or join-input fields. The multi-edge graph (a diamond join has two inbound `pipeline_track` edges; `blocked_by` lists unresolved parents) is on `sf runs show --json`, MCP `get_run`, and `sf export-run`.

`--include stages` without `--json` exits `1`. See [CI / headless](ci.md#including-stage-projections).

`sf run`, `sf runs` and `sf artifact` check the Host on the configured port before they start. If that Host reports a different `home_id` than this process, they print a warning on stderr that names both homes and points at `docker exec <container> sf …` or the Host's MCP endpoint, then continue. Runs started here will not appear in that Host's console. Set `STAGEFLOW_NO_HOST_HOME_WARNING=1` to silence it. stdout, `--json` output and exit codes are unchanged, except for the commands that read or publish through the Host (`sf runs list`, `show`, `verify`, `waiting`, `wait` and `sf artifact publish`): like `sf run`, they refuse a Host of another home and exit `1` instead of using the local store.

## `sf run-stage` {#sf-run-stage}

Run a single stage directly against the shared Stageflow service, without authoring a pipeline file — the CLI counterpart of the MCP [`start_run` with `stage`](mcp.md#tools) tool (it talks to the same running `sf ui`/`sf mcp` service over MCP). Distinct from the internal-only, worker-process-only `sf internal run-stage` below.

```bash
sf run-stage (--stage <path> | --stage-inline '<json>') (--task <path> | --task-inline '<json>' | --envelope-ref <runId>:<stageId>[:<attempt>] [--envelope-ref ...]) [--checkout <path>] [--model <id>] [--blocking] [--timeout-ms <n>] [--json]
```

| Flag | Description |
|------|-------------|
| `--stage` | Filesystem path to a catalog stage YAML file |
| `--stage-inline` | Inline stage body JSON (`{ id, system_prompt, io, ... }` — no `uses:`/`route:`/pipeline wrapper) |
| `--task` | Filesystem path to a catalog task YAML file |
| `--task-inline` | Inline task JSON (`{ id, goal, ... }`) |
| `--envelope-ref` | Resolve a previously stored `StageEnvelope` as this stage's input instead of a task: `<runId>:<stageId>[:<attempt>]`. Repeat the flag to pass more than one — each resolved payload is namespaced under its `stageId` in `input` (disambiguated by `runId` on a `stageId` collision), and summaries are combined into `goal` |
| `--checkout` | Optional working directory to use with `--envelope-ref` (`--task`/`--task-inline` carry their own checkout) |
| `--model` | Override the model/backend for this call only, ahead of the stage's own declared model |
| `--blocking` | Wait for the run to reach a terminal or waiting state and print the result in this same call, instead of just printing the run id |
| `--timeout-ms` | Wait budget in ms when `--blocking` is set |
| `--json` | Machine-readable JSON output |

Exactly one of `--stage`/`--stage-inline` is required, and exactly one of `--task`/`--task-inline`/`--envelope-ref`.

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | Async mode: call accepted, run started. Blocking mode: stage completed with a successful envelope |
| `1` | Tool-level error (bad input, validation failure, unknown `envelope_ref`), or blocking mode completed with a failed envelope |
| `2` | Blocking mode: the stage parked on a human-in-the-loop gate (`needs_input`), or the `--timeout-ms` budget elapsed before the run finished |

Async mode (the default) prints `{ runId, stageId }` and exits `0` immediately — poll or inspect with `sf runs show --run <runId>` / `sf runs wait --run <runId>` like any other run.

Examples:

```bash
# Async: start a catalog stage, print the run id
sf run-stage --stage stages/research.yaml --task tasks/research.task.yaml

# Blocking: wait for the result in this same call
sf run-stage --stage stages/research.yaml --task-inline '{"id":"t","goal":"Research it"}' --blocking

# Chain off a prior run's envelope instead of a task
sf run-stage --stage stages/summarize.yaml --envelope-ref 2026-09-21T17-44-36-201Z-9411d9:research --blocking

# Combine two prior results in one call
sf run-stage --stage stages/combine.yaml \
  --envelope-ref 2026-09-21T17-44-36-201Z-9411d9:research \
  --envelope-ref 2026-09-21T17-48-08-307Z-cc78f9:titleize \
  --blocking
```

Access is deliberately unrestricted, the same as the MCP tool: `sf run-stage` can run any catalog or inline stage the caller names, with no publish/allowlist step.

## `sf runs`

Inspect and control existing stored runs (in-progress, parked, or terminal). These verbs are not a 1:1 MCP tool list and they do not list pipelines or tasks. `sf run` stays the blocking start command.

```bash
sf runs list [--status created|queued|running|succeeded|failed|cancelled] [--since <iso>] [--pipeline <id-or-path>] [--json]
sf runs show --run <runId> [--from <sf-run.json>] [--json]
sf runs verify --run <runId> --stage <stageId> [--json]
sf runs recover --run <runId> --stage <stageId> [--guidance <text>] [--stop] [--json]
sf runs waiting [--run <runId>] [--json]
sf runs wait --run <runId> [--from <sf-run.json>] [--until any|waiting|terminal] [--timeout-ms <n>] [--json]
sf runs answer --run <runId> --stage <stageId> [--answer '<json>'] [--json]
sf runs feedback-decide --run <runId> --stage <sourceStageId> [--loop <loopId>] --decision extend|continue|abandon [--reason <text>] [--json]
sf runs retry --run <runId> --stage <stageId> [--json]
sf runs resume --run <runId> --stage <stageId> [--json]
sf runs abandon --run <runId> --stage <stageId> [--json]
sf runs cancel --run <runId> --reason <text> [--json]
sf runs delete --run <runId> [--force] [--json]
sf runs gc [--dry-run] [--json]
sf runs rerun --run <runId> [--json]
```

| Subcommand | Role |
|------------|------|
| `list` | Stored runs (same filters as MCP `get_run` (omit `runId`)) |
| `show` | Live `projectRun` for any run status (not the `export-run` completeness gate) |
| `verify` | After-phase verify attempts, verification dispositions, and evidence for one stage |
| `recover` | Explicitly retry or stop a manual-recovery stage |
| `waiting` | Waiting gates with `pending_prompt` |
| `wait` | Block until waiting, terminal, or timeout |
| `answer` | Submit an `AskOperatorAnswer` for a parked stage |
| `feedback-decide` | Resolve a feedback-loop `wait_for_human` decision (`extend` / `continue` / `abandon`) |
| `retry` | Retry a failed stage on the **same** run with the pipeline version the run started with; process waits until waiting or terminal |
| `resume` | Continue a timed-out failed attempt on the same session |
| `abandon` | Stop one running stage and mark it failed (`process_interrupted: operator abandoned stage`). Other running stages keep going, but nothing new is scheduled and the run ends `failed`. Use `cancel` to stop the rest. |
| `cancel` | Cancel a non-terminal run (`created` / `queued` / `running`). On a `failed` run that still has running stages (after an abandon, for example), it stops them and the run stays `failed`. |
| `delete` | Hard-delete a terminal run (`--force` cancels then deletes an active run) |
| `gc` | Retention SLIM/PURGE + bare-cache eviction (`--dry-run` report-only) |
| `start_run` with `from_run` | Start a new run from a stored run using the **current** pipeline file (inline runs reuse stored `pipeline_body`), the snapshotted task, and run-supplied skills; process waits until waiting or terminal |

`--from` is accepted on `show` and `wait` only (reads `runId` from a prior `sf run --json` file). `--answer` is `answer` only.

### Read vs mutate

| Kind | Verbs | Path |
|------|-------|------|
| Read | `list`, `show`, `verify`, `waiting`, `wait` | Through the running Host's HTTP API when a Host answers on the configured port, so they see whatever stores it runs on. Anything else on the port (a Host of another home, an older Host, another process) is refused the way `sf run` refuses it, with exit `1`. A relative `--pipeline` path is resolved against the current directory before it is sent. With nothing listening on the port, open the global run store in assert mode (no schema changes in the CLI); if `state.db` is missing or behind this binary, start the Host first and read through it |
| Mutate | `answer`, `feedback-decide`, `retry`, `resume`, `recover`, `abandon`, `cancel`, `delete`, `gc`, `start_run` with `from_run` | Sent over HTTP to the global service |

A Host that refuses a read (for example no or a wrong control token) is an error with exit `1`; the CLI does not fall back to the local store. Read verbs that open the store themselves (`list`, `show`, `verify`, `waiting`, `wait`, when no Host is running) and the related `sf artifact` / `sf envelope` / `sf export-run` commands do not apply migrations in the CLI process. When the database is missing or its schema version is behind, they start the Host the same way mutating verbs do, then open again in assert mode. Autostart may append to `$STAGEFLOW_HOME/service.log`.

Mutating verbs require the global service and do not write the store themselves. They probe `GET http://127.0.0.1:3847/livez` (1500 ms) and, when nothing answers, spawn a detached `sf mcp` on that port and poll until it is healthy (default 10 s, `STAGEFLOW_AUTOSTART_TIMEOUT_MS`). Exit `1` when the port is held by a non-Stageflow process, the spawn fails, or the wait times out. `sf run` starts runs the same way.

Until Slot 5 authentication, destructive mutate verbs (`cancel`, `delete`, `gc` and their REST routes) rely on the Host's `isMutatingApi` loopback `Host` / `Origin` gate and local bind assumptions — not a bearer token. Slot 5 must cover MCP tools as well as HTTP.

### Parked runs

A HITL park keeps store status `running`. `--status waiting` is not a valid `list` filter; use `sf runs waiting`.

### JSON and exits

`--json` pretty-prints one document. Two families:

**Inspect / wait / answer** — MCP field names for the overlapping verb:

| Verb | `--json` shape | Exit |
|------|----------------|------|
| `list` | `{ "runs": [ … ] }` | `0` success, `1` error |
| `show` | `projectRun` object | `0` success, `1` error |
| `verify` | Stage verification history: attempts, dispositions, checks, and evidence | `0` success, `1` error |
| `recover` | Completion result after an approved retry, or `{ "ok", "runId", "stageId" }` for `--stop` | `0` success, `1` error, `2` waiting after retry |
| `waiting` | `{ "waiting": [ … ] }` | `0` success, `1` error |
| `wait` | waitRun result: `ok`, `reason`, `elapsed_ms`, `until`, nested `run` | `0` for `waiting` / `terminal` / `already` / `timeout`; **130** (or platform abort) with `{ "error", "code": "aborted" }` |
| `answer` | `{ "ok": true }` | `0` on success even if the run parks again; `1` on error |
| `feedback-decide` | `{ "ok": true, "effect": "extended"\|"continued"\|"abandoned", "loopId" }` | `0` on success; `1` on error |

Do not treat `answer` `{ "ok": true }` as terminal — call `sf runs wait` / `waiting` for the next state. Do not reuse `sf run` exit `2` for a completed `wait` that woke on waiting.

**Retry / resume / rerun / abandon / cancel / delete / gc:**

| Verb | `--json` shape | Exit |
|------|----------------|------|
| `retry`, `start_run` with `from_run` | `sf run` completion JSON (`ok`, `outcome`, `runId`, …) | `0` succeeded, `1` failed/busy/cancelled, `2` waiting |
| `resume` | `{ "ok", "runId", "stageId", "attemptIndex" }` | `0` success, `1` error |
| `abandon` | `{ "ok", "runId", "stageId" }` | `0` success, `1` error |
| `cancel` | `{ "ok", "runId" }` | `0` success, `1` error |
| `delete` | `{ "ok", "runId" }` | `0` success, `1` error |
| `gc` | `{ "slimmed", "purged", "bareCachesEvicted" }` | `0` success, `1` error |

### `sf runs list`

| Flag | Description |
|------|-------------|
| `--status` | `created` \| `queued` \| `running` \| `succeeded` \| `failed` \| `cancelled` |
| `--since` | ISO timestamp; keep runs with `created_at >= since` |
| `--pipeline` | Match `pipeline_id` or `pipeline_path` |
| `--json` | Pretty-printed `{ "runs": [ … ] }` |

Without `--json`, each run is one line: status, when it started, pipeline, and run id. A run waiting on a person ends with `on <stage>`. A failed run ends with `at <stage>`. An empty list prints `No runs.`

### `sf runs show`

| Flag | Description |
|------|-------------|
| `--run` | Run id (optional when `--from` provides `runId`) |
| `--from` | Read `runId` from a prior `sf run --json` output file |
| `--json` | Pretty-printed `projectRun` |

Without `--json`, `sf runs show` prints a snapshot of the same timeline as `sf run`: the run id and status, the pipeline, the pinned catalog revision, task, binding, start and finish time, duration, and cost, then each stage with its elapsed time and one result line. A failed stage keeps its reason. A stage waiting on a person keeps the question. The last lines are the console URL and, when there is one action to take, `sf runs answer`, `sf runs retry`, or `sf runs feedback-decide`.

The pipeline line is followed by a `Revision:` line: the first 12 hex characters of the run's [catalog revision](catalog-revisions.md#how-runs-use-revisions) hash (without the `sha256:` prefix), or `none` for a pipeline outside the project folder, an older inline run, or a run started before revisions. `--json` gains one key, `catalog_revision` (the full `sha256:…` hash, or `null`); no existing key changes.

Works for in-progress and parked runs. `sf export-run` writes the same `projectRun` object (including `pipeline_track`; diamond joins show both inbound edges) and does not take a separate `--json` flag. `--include stages` on `sf run --json` stays a flat `stages[]` list and does not carry that graph.

When a feedback loop is active or waiting, `--json` includes `active_feedback_loop` and `feedback_loops` (history with replays / stage passes). On `on_max_replays: wait_for_human`, the loop source pass is `waiting` while parked, then `succeeded` after `extend`/`continue` or `failed` after `abandon`. See [YAML catalog — Feedback loops](yaml-catalog.md#feedback-loops).

### `sf runs verify`

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--stage` | Stage id (required) |
| `--json` | Attempt-scoped verification dispositions, checks, and stored evidence |

Use this to see whether verification ran, why an after-phase verify item failed, and what an
automatic repair later changed. It is intentionally stage-scoped, so run listings do
not carry command output.

### `sf runs recover`

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--stage` | Stage id (required) |
| `--guidance` | Optional instruction recorded for the next agent attempt |
| `--stop` | Record the decision to leave the stage failed; cannot be combined with `--guidance` |
| `--json` | Completion JSON after retry, or the recorded stop decision |

Only a stage with `on_verify_fail.mode: manual` that failed after-phase verification is
eligible. A recovery retry starts a fresh attempt; a stop is terminal for that stage
in this run.

### `sf runs waiting`

| Flag | Description |
|------|-------------|
| `--run` | Limit to one run (omit to scan all) |
| `--json` | Pretty-printed `{ "waiting": [ … ] }` (MCP `list_waiting` fields, including `pending_prompt`) |

Without `--json`, each gate is the run, the stage, the question, and the command to answer it (`sf runs answer`, or `sf runs feedback-decide` when the gate is a feedback-loop decision). An empty scan prints `Nothing is waiting.`

For `waiting_kind: "feedback_loop_decision"`, entries also carry `feedback_loop_id` and `deferred_target` (exhausted `wait_for_human` loop). Resolve with [`sf runs feedback-decide`](#sf-runs-feedback-decide).

### `sf runs wait`

| Flag | Description |
|------|-------------|
| `--run` | Run id (optional when `--from` provides `runId`) |
| `--from` | Read `runId` from a prior `sf run --json` output file |
| `--until` | `any` (default), `waiting`, or `terminal` |
| `--timeout-ms` | Wait budget in ms. Default `60000`. Must be in `(0, 240000]`. |
| `--json` | Pretty-printed waitRun result |

`reason` is `waiting` \| `terminal` \| `timeout` \| `already`. Timeout is success (`ok: true`, exit `0`); the run is unchanged. Abort cancels only the wait, not the run. Without `--json`, a finished wait prints that reason in a sentence and then the same snapshot as `sf runs show`.

Park-and-answer loop:

```
sf runs waiting → sf runs answer → sf runs wait --until any
  reason waiting  → waiting then answer
  reason terminal → done
  reason timeout  → wait again
```

### `sf runs answer`

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--stage` | Stage id (required) |
| `--answer` | `AskOperatorAnswer` JSON. Omit this on a terminal to be asked instead |
| `--json` | `{ "ok": true }` on success; adds `"verification": "failed_retrying"` when after-phase verification failed and the stage is being repaired (new attempt, new gate) |

On a terminal, omitting `--answer` loads the parked gate and asks the same way as `sf run`: `1` / `accept` or `2` / `reject`, a typed line, or each part of a multi-question gate. An artifact gate prints the file path first. If `--answer` is omitted and stdin is not a terminal, the command reads one JSON answer from stdin. `--json` never asks; it requires `--answer` or that stdin JSON. A terminal with no answer and no prompt exits `1`.

Answer kinds match [HITL](hitl.md) (`free_text`, `confirm`, `artifact_backed`, `multi_question`).

### `sf runs feedback-decide` {#sf-runs-feedback-decide}

Resolve a feedback-loop park when the source policy uses `on_max_replays: wait_for_human` and the loop is `waiting_for_human`.

```bash
sf runs feedback-decide \
  --run <runId> \
  --stage <sourceStageId> \
  [--loop <loopId>] \
  --decision extend|continue|abandon \
  [--reason <text>] \
  [--json]
```

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--stage` | Feedback-loop **source** stage id (required) |
| `--loop` | Optional loop id when more than one loop could match |
| `--decision` | `extend` — bump `max_replays` by one and accept the deferred `send_back`. `continue` — treat the source as succeeded and advance downstream. `abandon` — fail the source (and typically the run) |
| `--reason` | Optional text persisted on `feedback_loop_decided` for `extend`, `continue`, and `abandon` |
| `--json` | `{ "ok": true, "effect": "extended"\|"continued"\|"abandoned", "loopId" }` |

Same semantics as MCP [`decide_feedback_loop`](mcp.md#decide_feedback_loop) and `POST /api/runs/:runId/stages/:stageId/feedback-decision`. Mutate rules apply (needs the global service on the default port; auto-started when absent).

Inspect loop state with `sf runs show --json` (`active_feedback_loop`, `feedback_loops`) and `sf runs waiting` (`waiting_kind: "feedback_loop_decision"`).

### `sf runs retry` / `resume` / `abandon` / `start_run` with `from_run`

Human/API parity for the remaining control verbs. Waiting stages are not retryable or abandonable. `resume` continues an **interrupted** stage or a **timed-out** failed attempt on the same session (does not start a new attempt). `retry` keeps the run's pinned [catalog revision](catalog-revisions.md#how-runs-use-revisions) (a run with no revision, such as one on a pipeline outside the project folder, reads its file again). `start_run` with `from_run` (and console **Start fresh** / `POST …/rerun`) read the current pipeline file, reuse inline `pipeline_body` when there is no path, copy run-supplied skills from the source workspace, and fail with `run_skills_unavailable` when those skills are missing or no longer match what was sent. Both `retry` and `from_run` block in-process until waiting or terminal (same `0` / `1` / `2` as `sf run`). MCP `{ "runId" }` fire-and-forget is not the CLI contract.

### `sf runs cancel`

Cancel a non-terminal run. Required `--reason` is stored as `cancel_reason`.

```bash
sf runs cancel --run <runId> --reason <text> [--json]
```

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--reason` | Free-text cancel reason (required) |
| `--json` | `{ "ok": true, "runId" }` |

Never-started stages end `skipped`. Stages that had started end `failed` with `process_interrupted: operator cancelled run`. Signals live stage workers via process-group kill (SIGTERM, then SIGKILL escalation) so agent grandchildren are included. Same mutate / Slot 5 auth notes as other destructive Host verbs.

### `sf runs delete`

Hard-delete a terminal run (store + workspace + worktree + run branch + A2A). Irreversible.

```bash
sf runs delete --run <runId> [--force] [--json]
```

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--force` | Cancel first when the run is still `created` / `queued` / `running`, then delete |
| `--json` | `{ "ok": true, "runId" }` |

Without `--force`, an active run returns an error. Same Slot 5 auth caveat.

### `sf runs gc`

Run retention GC (SLIM, then PURGE, then bare-cache eviction).

```bash
sf runs gc [--dry-run] [--json]
```

| Flag | Description |
|------|-------------|
| `--dry-run` | Report candidates only (default without this flag is execute) |
| `--json` | `{ "slimmed", "purged", "bareCachesEvicted" }` |

`--dry-run` is report-only; omitting it mutates. Matching MCP tool is `delete_runs` with `gc: true` with `execute` (default `false` = dry-run). No operator-console GC button in this release.

## `sf agents`

Manage project-owned agents (`agents/*.agent.yaml`). Like `sf run` and `sf trigger`, this is an HTTP client of the shared global Stageflow service, which it starts if nothing is listening. Every request carries the project of the current directory as `project_root`. There is no `sf agents create`, `save` or `archive`: write the YAML file (or use the console), and use the [`save_agent` with `mode: create`/`save_agent`/`archive_agent` MCP tools](mcp.md#agent-tools) or the [REST API](agent-api.md) from scripts. `chat` streams a real reply.

```bash
sf agents list [--json]
sf agents get <id> [--json]
sf agents validate <file.agent.yaml> [--json]
sf agents enable <id> [--json]
sf agents disable <id> [--json]
sf agents history <id> [--json]
sf agents restore <id> <revision> --base <current revision> [--json]
sf agents sessions <id> [--status <status>] [--json]
sf agents session <id> <sessionId> [--json]
sf agents chat <id> --message <text> [--session <sessionId>] [--json]
sf agents approve <id> <sessionId> [--json]
sf agents deny <id> <sessionId> [--json]
```

`restore` needs `--base`, the revision you looked at; if the agent has moved on since, the restore is refused instead of overwriting a newer edit. Without `--base` it prints the current revision. `chat` exits non-zero when the Host closes the stream before a reply or an error arrives (with `--json` it prints an error object).

| Subcommand | Human output (default) | `--json` |
|------------|------------------------|----------|
| `list` | `id`, `vN`, `enabled`/`disabled`/`invalid`, name (tab separated) | `{ "agents": [ … ] }` |
| `get` | the canonical YAML (`(no valid revision)` when the file is invalid) | the full agent view |
| `validate` | `error`/`warning` lines on stderr, then `valid` | `{ "issues": [ … ], "warnings": [ … ], … }` |
| `enable`, `disable` | `<id> enabled (vN)` | `{ "agent": { … } }` |
| `history` | `vN`, time, source, summary | `{ "revisions": [ … ] }` |
| `restore` | `<id> restored vN as vM` | `{ "agent": { … } }` |
| `sessions` | id, status, source, updated, title | `{ "sessions": [ … ], … }` |
| `session` | the transcript, one message per block | the full session |
| `chat` | the reply streams to stdout; `session <id>` goes to stderr | the final session object |
| `approve`, `deny` | `Approved <tool>` / `Denied <tool>` | `{ "approval": { … }, "session": { … } }` |

`--status` takes a session status (`open`, `running`, `waiting`, `held`, `closed`); an unknown one is refused. `sessions` shows the first page only (up to 25).

**Exit codes:** `0` success, `1` any failure: a usage error (the usage text is printed), a refused request (the `agent.*` error code and message are printed, with field issues when there are any), the Host not reachable, or `validate` finding errors. With `--json` a failure prints `{ "code", "message", "issues" }` on stdout.

See [Agents](agents.md) and [YAML catalog — Agents](yaml-catalog.md#agents-agent-yaml).

## `sf trigger`

Inspect and fire catalog `*.trigger.yaml` definitions (see [YAML catalog — Triggers](yaml-catalog.md#triggers-trigger-yaml)). Like `sf run`/`sf runs`, this is an HTTP client of the shared global Stageflow service (auto-started if nothing is listening).

```bash
sf trigger list [--json]
sf trigger show <id> [--json]
sf trigger fire <id> [--task-inline '<json>'] [--json]
```

There is no `sf trigger create`; creating a `*.trigger.yaml` is done through `POST /api/triggers`, the `save_trigger` MCP tool with `mode: create`, or the operator console's New Trigger panel — not the CLI.

| Subcommand | Role |
|------------|------|
| `list` | Catalog-authoritative list of every trigger, overlaid with its last-recorded fire state (if any) |
| `show` | One trigger's catalog fields plus `last_fired_at` / `last_run_id` when it has fired before, and `next_run_at` for a `schedule`-kind trigger |
| `fire` | Resolve the trigger's `pipeline`/`task` refs and start a real run through the same `start_run` path the CLI/MCP/console use |

`kind: manual` triggers only run when fired explicitly. `kind: schedule` triggers also fire on their own on a running Host, per their `cron`/`timezone` (catch-up-once-on-boot if the Host was down past the due time — see [YAML catalog — Triggers](yaml-catalog.md#triggers-trigger-yaml)); firing one manually with `sf trigger fire` still works the same as any other trigger. `kind: event` triggers with `event.source: github.*` fire on their own via the GitHub poll adapter, and with `event.source: webhook` fire on an inbound `POST /api/triggers/:id/webhook` request (see below) — other `event.source` values still only load and validate, with no adapter driving them yet (see [Architecture](architecture.md)).

### `sf trigger list`

| Flag | Description |
|------|-------------|
| `--json` | Pretty-printed `{ "triggers": [ … ] }`, each item the trigger's catalog fields plus `definition_ref`, and `last_fired_at` / `last_run_id` / `next_run_at` when present |

Without `--json`, each trigger is one line: id, kind, enabled or disabled, pipeline, and the last run id when it has fired. An empty catalog prints `No triggers.` `sf trigger show` prints those fields on their own lines, plus the schedule or event, when it last fired, and when it fires next.

**Exit codes:** `0` success, `1` error (for example no catalog found).

### `sf trigger show`

| Flag | Description |
|------|-------------|
| `<id>` | Trigger id (required) |
| `--json` | Pretty-printed trigger object (same shape as one `list` item) |

**Exit codes:** `0` success, `1` error (unknown trigger id).

### `sf trigger fire` {#sf-trigger-fire}

```bash
sf trigger fire manual-hello-world --json
sf trigger fire dynamic-hello --task-inline '{"id":"t","goal":"Research it"}' --json
```

| Flag | Description |
|------|-------------|
| `<id>` | Trigger id (required) |
| `--task-inline` | Inline task JSON (`{ id, goal, ... }`), same shape and parsing as `sf run-stage`'s `--task-inline` (`src/cli/runStageCommand.ts`) — required to fire a dynamic-mode trigger (`task` absent from its `*.trigger.yaml`), rejected for a catalog-mode trigger (`task` set) |
| `--json` | JSON output — start-failure or completion shape, see below |

Resolves the trigger, starts a run, and blocks until that run reaches a terminal or waiting state — the same completion contract as `sf run`.

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | Pipeline succeeded |
| `1` | Failed (unknown trigger id, disabled trigger, dangling `pipeline`/`task` ref, mode mismatch, malformed `--task-inline` JSON, stage error, cancelled, or busy start) |
| `2` | Pipeline waiting on operator input |

**JSON outcomes** (`--json`) follow the same `sf run` completion shape (`ok`, `outcome`, `runId`, …) on success. On a start failure (unknown id, disabled trigger, an unresolved ref, or a mode mismatch), the JSON body is the same shape as `sf run`'s start-failure JSON (`reason`, optional `code`), still exit `1`.

A disabled trigger (`enabled: false`) fails fire with a reason mentioning "disabled" (HTTP `409`). An unknown trigger id fails with a reason naming the id (HTTP `404`).

**Catalog vs. dynamic mode rejections** (HTTP `422`, exit `1` — see [YAML catalog — Triggers](yaml-catalog.md#triggers-trigger-yaml)):

| Code | When | JSON body |
|------|------|-----------|
| `trigger.task_override_not_allowed` | A catalog-mode trigger (`task` set) is fired with `--task-inline` supplied | `{ "ok": false, "outcome": "failed", "reason": "Trigger \"<id>\" already has a catalog task \"<task>\"; task override is not allowed", "code": "trigger.task_override_not_allowed" }` |
| `trigger.task_required` | A dynamic-mode trigger (`task` absent) is fired with no `--task-inline` | `{ "ok": false, "outcome": "failed", "reason": "Trigger \"<id>\" has no catalog task; a task must be supplied when firing", "code": "trigger.task_required" }` |

Without `--json`, both print as `<code>: <reason>` on stderr.

HTTP: `GET /api/triggers`, `GET /api/triggers/:id`, `POST /api/triggers/:id/fire` with an optional `task` body field (`202` with `{ runId, queued?, queuePosition?, queuedCode? }` on accept, `422` with `{ error, code }` on a mode mismatch). Same mutate / loopback gating notes as other mutating Host verbs (see [`sf runs`](#sf-runs) above).

There is also `POST /api/triggers/:id/webhook` for a `webhook`-sourced `event`-kind trigger — see [YAML catalog — Webhook adapter](yaml-catalog.md#webhook-adapter-eventsource-webhook). A delivery id is taken from the first header present: `Idempotency-Key` (1 to 255 characters), `X-GitHub-Delivery`, `X-Gitlab-Event-UUID`, `Webhook-Id`, or `Svix-Id`. A repeat of that id does not start another run. It has no `sf trigger`/CLI or MCP counterpart: it's called by whatever external service sends the webhook, not by an operator, and it authenticates via the trigger's own HMAC signature rather than a bearer token.

A trigger with `revision:` or `channel:` whose revision is not stored fails with `trigger.revision_not_found` (HTTP `404`, exit `1`) and starts no run. The fire is still recorded, with no run id. See [Revisions and channels](yaml-catalog.md#revisions-and-channels).

## `sf publish` {#sf-publish}

Point a channel at a stored revision of a pipeline or an agent. Triggers, email rules and agent entry points that name the channel then run that revision until it is published again. See [Revisions and channels](yaml-catalog.md#revisions-and-channels).

```bash
sf publish <pipeline-file|agent-id> --channel <name> [--revision <hash|n>] [--json]
```

- **`<pipeline-file>`**: a `*.pipeline.yaml` path inside the project, relative to the current directory. An argument that ends in `.pipeline.yaml` or `.pipeline.yml`, or contains a `/`, is a pipeline file. Anything else is an agent id.
- **`--channel`**: lowercase letters, digits, `.`, `_` or `-`, at most 64 characters. `latest` is reserved and refused.
- **`--revision`**: a pipeline revision hash (`sha256:…`), or an agent revision number. Without it, a pipeline's current files are compiled and stored, and an agent's file is read first, the way the Host reads it, and its current revision (the one a new session takes) is used. An agent file with an invalid edit is refused with `agent.invalid`, because its current revision would not be what the file says; name a stored revision with `--revision` to publish anyway.

It writes the run store under `$STAGEFLOW_HOME` directly, with or without a running Host.

`--json` prints one document. On success:

```json
{
  "ok": true,
  "target": { "kind": "pipeline", "projectKey": "…", "entry": "pipelines/release.pipeline.yaml" },
  "channel": "stable",
  "revision": "sha256:…",
  "compiled": true,
  "updated_at": "2026-12-13T10:00:00.000Z"
}
```

`projectKey` identifies the project, so two projects with the same pipeline path keep separate channels. An agent target is `{ "kind": "agent", "projectKey": "…", "agentId": "support-bot" }`, and its `revision` is a number. `compiled` is `true` only when the files were compiled for this publish. On failure: `{ "ok": false, "code": "…", "error": "…" }`.

| Exit | When |
|------|------|
| `0` | Published |
| `1` | Refused: missing arguments, `channel.reserved`, `channel.invalid_name`, `revision.not_found`, `agent.not_found` (no agent file or stored revision), `agent.invalid` (the agent file has an invalid edit), `agent.sync_failed` (the agent file could not be read), `revision.storage_failed` (the revision store failed), `pipeline.invalid` (the files don't compile), `pipeline.outside_project` |

HTTP: `POST /api/channels` with `{ "target": "pipeline:<path>" | "agent:<id>", "channel", "revision"?, "project_root"? }` returns the same fields without `ok` (`404` for `revision.not_found` and `agent.not_found`, `422` for `agent.invalid`, `500` for `agent.sync_failed` and `revision.storage_failed`, `400` otherwise). `GET /api/channels?target=…` returns `{ target, channels: [{ channel, revision, updated_at }] }`. MCP: [`publish_channel`](mcp.md).

## `sf envelope get`

Read a stage envelope or CI handoff JSON from the run store.

```bash
sf envelope get --run <runId> --stage <stageId> [--json] [--from <sf-run.json>] [--detect-stage <id>] [--format envelope|handoff]
```

| Flag | Description |
|------|-------------|
| `--run` | Run id (optional when `--from` provides `runId`) |
| `--stage` | Stage id to read (required). |
| `--from` | Read `runId` / `runDir` from a prior `sf run --json` output file |
| `--detect-stage` | For `--format handoff`: when this stage emitted `fork_choice: []`, output `{ skipped: true }` and exit `0` |
| `--format` | `envelope` (default) — raw stage envelope; `handoff` — downstream deliverables shape |
| `--json` | Print JSON to stdout |

**Handoff format** (`--format handoff`):

| Shape | When |
|-------|------|
| `{ "skipped": true }` | Detect stage emitted `fork_choice: []` (when `--detect-stage` is set) |
| `{ skipped: false, runId, runDir, stageId, diagrams: [{ diagram_type, spec_path, summary }] }` | Author stage succeeded with spec artifacts |

With `--from sf-run.json`, handoff requires the run document to have `outcome: "succeeded"` and `ok: true`.

**Exit codes:** `0` success, `1` error (missing args, envelope not found, handoff build failure).

Example (Archify-on-PR):

```bash
sf envelope get --from sf-run.json --stage author-diagrams \
  --detect-stage detect-changes --format handoff --json > envelope.json
```

See [CI: handoff envelope extraction](ci.md#handoff-envelope-extraction) and [Envelopes: CI consumption](envelopes.md#ci-consumption).

## `sf export-run`

Export a portable run projection for debug or audit.

```bash
sf export-run --run <runId> [--from <sf-run.json>] [--out <file>]
```

| Flag | Description |
|------|-------------|
| `--run` | Run id (optional when `--from` provides `runId`) |
| `--from` | Read `runId` from a prior `sf run --json` output file |
| `--out` | Write JSON to a file under the current working directory (stdout when omitted). Path must stay under cwd (no `..`); absolute paths are accepted when they realpath to the same directory (for example `/tmp` vs `/private/tmp` on macOS). |

Writes the full `projectRun` projection (includes `pipeline_track` and waiting fields). Accepts any recorded run status. Does not take `--json` (the payload itself is JSON).

**Exit codes:** `0` success, `1` error.

## `sf debug-run`

Write a capped, redacted post-mortem JSON bundle for a run (manifest, stage events, verification evidence, stream-log tails, and related debug fields).

```bash
sf debug-run <runId> [--out <file>]
```

| Flag | Description |
|------|-------------|
| `<runId>` | Run id (required) |
| `--out` | Write JSON to a file under cwd (stdout when omitted). Same path rules as `sf export-run`. |

Output is UTF-8 JSON (not a `.tgz`). Does not take `--json`.

**Exit codes:** `0` success, `1` error.

## `sf backup`

Consistent live snapshot of the durable store (`VACUUM INTO`), written under `$STAGEFLOW_HOME/backups/` by default. Default archives include provider credentials (mode `0600`) and must be treated as secrets. See [Docker and self-hosting](docker.md).

```bash
sf backup [--out <file>] [--db-only] [--no-credentials] [--no-artifacts] [--include-a2a-artifacts] [--json]
```

| Flag | Description |
|------|-------------|
| `--out` | Destination path (refuses `$STAGEFLOW_HOME/worktrees/` and `runs/`) |
| `--db-only` | Bare DB snapshot instead of tar.gz |
| `--no-credentials` | Omit `agent/auth.json` |
| `--no-artifacts` | Omit published artifact bytes under `artifacts/` (default includes them) |
| `--include-a2a-artifacts` | Include A2A artifact bytes |
| `--json` | Print metadata JSON |

HTTP: `POST /api/backup`, `GET /api/backup/<name>` (both require **drive** scope).

## `sf archive`

One tar.gz of everything this Host keeps, with a manifest as the last member. It covers the paths [`sf backup`](#sf-backup) leaves out: the workspace catalog, memories, channel connections, MCP servers, agent transcripts, Workshop drafts, the identity database and run files. See [Data directory](data-directory.md) for what each path is.

```bash
sf archive [--out <file>] [--include-secrets] [--include-a2a-artifacts] [--json]
```

| Flag | Description |
|------|-------------|
| `--out` | Destination path (refuses `$STAGEFLOW_HOME/worktrees/` and `runs/`); default is under `$STAGEFLOW_HOME/backups/` |
| `--include-secrets` | Also copy provider credentials, channel and MCP secrets and the MCP sign-in store. The archive is then marked `contains_secrets: true` and must be treated as a secret |
| `--include-a2a-artifacts` | Include A2A artifact bytes |
| `--json` | Print metadata JSON (`path`, `bytes`, `sha256`, `file_count`, `left_out_count`, `contains_secrets`, `archive_version`) |

Secrets are left out by default, with one exception: `agent/models.json` (model routing and provider pins) is copied without any key, token, secret, password or authorization field and without request `headers`, and the manifest marks it `"note": "keys and headers removed"`; a copy that cannot be read as JSON is left out with the reason. `--include-secrets` copies it as it is. The first member is a small `.stageflow-archive` marker (format and Stageflow version) and the last is `manifest.json`. The manifest lists every file with its size and SHA-256, and every path left out with the reason (disposable, a secret, or not in the inventory). Run files exclude agent directories, credentials, `node_modules` and `.git`. The archive is written with mode `0600` and opens with a standard `tar -xzf`. It needs free space for the data it copies and stops early when there is not enough.

[`sf restore`](#sf-restore) restores an archive as well as a backup.

HTTP: `POST /api/archive` with `{ "include_secrets"?: boolean, "include_a2a_artifacts"?: boolean }` builds one under `backups/` and answers `{ name, bytes, sha256, file_count, left_out_count, contains_secrets, archive_version, stageflow_version, created_at }` (never the path); `GET /api/archive/<name>` streams it. Both require **drive** scope. Only one archive is built at a time (`409 archive_in_progress`); `507 archive_insufficient_space` when the disk is too full.

## `sf restore`

Whole-store restore of a backup or an [`sf archive`](#sf-archive) archive (detected by its manifest). Host must be down (probes `GET /livez`; never calls `ensureGlobalService`). Previous `state.db` is moved aside as `*.pre-restore-<ISO>`.

```bash
sf restore <file> [--force] [--json]
```

| Flag | Description |
|------|-------------|
| `--force` | Allow major `stageflow_version` mismatch |
| `--json` | Machine-readable result |

With `--json` a failure prints one object `{ "ok": false, "error": "<message>", "code": "<code>" }` on stdout and exits non-zero, like the other `--json` verbs.

HTTP: `POST /api/restore` with `{ "backup": "<name>" }` (drive) → `202` then drain; boot applies before opening the store.

A backup that contains published artifact bytes is staged beside the data directory and checked before it replaces `artifacts/`. The database is copied first. The previous `artifacts/` tree is then renamed aside, the staged tree is renamed into place, and the aside copy is deleted. If that swap fails, or if taking the store lock fails, the staged `.artifacts-incoming-<stamp>` directory is removed and the previous tree and the previous `state.db` are put back. Restore then reports `restore_failed` or `restore_store_busy`. A backup with no artifact bytes (`--no-artifacts`, `--db-only`, or an older archive) leaves the current `artifacts/` tree in place. `sf restore --json` then includes `warnings: [{ "code": "artifacts_not_in_backup", "message": "..." }]`, and the same integrity check lists rows whose content is missing. A directory member, or any member that cannot be written as a file because the name already exists, is `restore_bad_member`. A device, FIFO, character, or block member is `restore_unsafe_member`. This path reads the whole decompressed tar into memory (the same `readFileSync` pattern as before). The practical limit is 1.5 GiB of decompressed member bytes; past that, restore fails with `restore_failed` and does not load the archive.

Restoring onto a build whose SQLite cannot create FTS5 does not crash the Host. Search logs once and uses the text scan until a later start can create the table; body text is indexed again as the repair pass runs. See [Search](artifacts.md#search).

An archive restore verifies every file against the manifest's size and SHA-256 and every entry against the allowed names before it touches anything. Files the archive carries are placed in the data directory, and a file that already exists is moved aside as `<name>.pre-restore-<ISO>`; files the archive does not carry stay as they are. Secret files are restored only when the archive contains them (`--include-secrets` when it was made). A symbolic link is restored only when it stays inside the data directory; others are skipped and listed. An archive from a newer Stageflow minor version is refused, and `--force` does not change that; a different major version is refused unless `--force` is given. It stops early when the staging area lacks room. The store is replaced last; if anything fails while the files are being put in place, every file moved or placed so far is put back, and the old store stays where it was.

## `sf export`

Whole-instance NDJSON export (header + one `projectRun` line per run, including non-terminal). Not a backup; restore does not accept exports. Does not take `--json` (the stream itself is NDJSON).

```bash
sf export --all [--status <status>] [--since <iso>] [--pipeline <id-or-path>] [--out <file>]
```

HTTP: `GET /api/export` (**read** scope) with the same query filters.

## `sf artifact`

List, show, publish, promote, refresh, query, and delete artifacts in the artifact index, or read a run workspace file as UTF-8 text.

Like other store verbs, `list` and `show` open `$STAGEFLOW_HOME` SQLite directly. `publish`, `delete`, `origins`, `approve-origins`, and `revoke-origins` do the same. When the database is missing or its schema is behind this binary, they start the Host to apply migrations, then open again (same as `sf runs list` and `sf artifact read`).

### `sf artifact list`

```bash
sf artifact list [--q <text>] [--kind <kind>] [--owner <pipeline:stage|agent:id>] [--tag <tag>]
  [--status <available|expired>] [--live] [--scope <project|session>] [--sort <updated|title|size>] [--order <asc|desc>]
  [--project-root <wire id or path>] [--limit <n>] [--json]
```

| Flag | Description |
|------|-------------|
| `--q` | Passed to the index search (`q`). Matches title, description, tags, summary, owner, and extracted text (Markdown, text, CSV, JSON; first 64 KiB). HTML, images, and live snapshots are not searched. See [Search](artifacts.md#search). |
| `--kind` | Passed to the index (`kind`). A value without a dot matches that prefix (`static` matches `static.markdown`). |
| `--owner` | Passed to the index. `pipeline:stage` or `stage:<pipeline>:<stage>` for a stage, `agent:<id>`, or `guide` for cards the Guide saved. |
| `--tag` | Passed to the index (`tag`). |
| `--status` | Passed to the index: `available` or `expired`. |
| `--live` | Passed as `live=true`: only artifacts whose kind starts with `live.`. |
| `--scope` | `project` (default) omits session artifacts. `session` lists only those. |
| `--sort` | Passed to the index: `updated` (default), `title`, or `size`. |
| `--order` | Passed to the index: `asc` or `desc`. Default is `desc`, except `title`, which defaults to `asc`. |
| `--project-root` | Catalog wire id or absolute path; passed through to the index query. |
| `--limit` | Max rows (`1`–`100`, default `50`). |
| `--json` | Print `{ "artifacts": […], "next_cursor": string \| null }` (same field names as `GET /api/artifacts`). With `--q`, the page also includes `match_count`, and `next_cursor` continues the ranked search. |

Human output is a compact table: `KEY`, `KIND`, `TITLE`, `OWNER`, `RUN` (the same short run id the console uses, so a timestamp-prefixed id is not cut to `2026-11-`), `STATUS` (blank, `expired`, or `LIVE` / `LIVE/fresh` / `LIVE/stale` / `LIVE/error` / `LIVE/refreshing`), `UPDATED` (UTC). Newest first. Empty index: `No artifacts.`

**Exit codes:** `0` success; `1` usage error, invalid query, or store unavailable.

### `sf artifact show <key>`

```bash
sf artifact show <ownerKey>/<id> [--project-root <wire id or path>] [--json]
```

`key` is the same form as in list output and the REST route: `stage:<pipeline>:<stage>/<id>`, `agent:<id>/<id>`, or `guide/<id>` (no project prefix). When the same owner and id exist in several projects, pass `--project-root` to disambiguate.

**Exit codes:** `0` success; `1` not found (`artifact.not_found`), ambiguous owner/id across projects (`artifact.ambiguous`, project roots listed on stderr), invalid key, or other error.

Human output is one field per line: `key`, `title`, `kind`, `status`, `owner`, `source` (run, stage, attempt), `updated`, and `expires` or `expired` (reason and time). A live artifact also prints `live` (`LIVE` or `LIVE/<status>`), `last refreshed`, `last error`, `bindings` (`id`, function, `read-only`), and `refresh` (the policy, or `-`). With `--json`, stdout is the artifact record object, including `live` when the kind is `live.declarative` or `live.html`, or `{ "error", "code" }` (and `project_roots` when ambiguous) on failure. `--json` is unchanged by the human summary.

### `sf artifact promote <key>`

```bash
sf artifact promote <ownerKey>/<id> [--project-root <wire id or path>] [--json]
```

Clears `expires_at` and sets `scope` to `project`. The artifact then appears on the default list. A key that is not a session artifact is `artifact.not_session`. An expired session artifact is `artifact.expired`.

**Exit codes:** `0` success; `1` not found, not a session artifact, expired, or store unavailable.

### `sf artifact publish` {#sf-artifact-publish}

Copy a static file into the keep-class artifact store. Same caps and version rules as [Publishing](artifacts.md#publishing).

```bash
sf artifact publish --owner <pipeline:stage|agent:id> --id <id> --kind <kind> --title <title>
  [--description <text>] [--tag <tag>]... [--summary <text>] [--manifest <file>]
  [--project-root <wire id or path>] (--file <path> | --stdin) [--json]
```

`--owner` is `pipeline:stage` (or `stage:<pipeline>:<stage>`) or `agent:<id>`. Pass exactly one of `--file` or `--stdin`. `--tag` may be repeated. The recorded source is `console`. `--kind live.declarative` stores the program from `--file` or `--stdin` and the JSON object in `--manifest` (`format`, `library`, `bindings`, optional `refresh`). `--kind live.html` stores the HTML document from `--file` or `--stdin` and the JSON object in `--manifest` (`format` `html`, `csp`, `bindings`, optional `refresh`). `--manifest` is required for both live kinds. A document that references an origin the manifest does not declare exits 1 with `artifact.html_csp_violation`.

When a Host answers on the configured port, the CLI publishes through it (`POST /api/artifacts`, with the control token), so the artifact lands in the Host's stores. Anything else on the port (a Host of another home, an older Host, another process) is refused the way `sf run` refuses it: exit 1 with code `artifact.store_unavailable`. With nothing listening on the port it publishes into the local store. A Host that refuses the request exits 1 with code `artifact.host_refused` and does not fall back to local files.

Human output is `Published <key> version <N>` or `Unchanged <key> version <N>`. `--json` prints `{ "key", "version", "project_root", "url", "unchanged" }`.

**Exit codes:** `0` success; `1` validation error, ambiguous project, or store unavailable. With `--json`, stdout is `{ "error", "code" }` and `issues` when the body was rejected.

### `sf artifact refresh <key>`

```bash
sf artifact refresh <ownerKey>/<id> [--binding <id>]... [--if-stale] [--project-root <wire id or path>] [--json]
```

Runs the live bindings now, or only the ids passed with `--binding` (repeat the flag). `--if-stale` runs a binding only when its snapshot is missing, failed, or older than the effective TTL (the manifest `ttl_seconds`, or 300 seconds when that field is omitted). A fresh snapshot is reused: the function is not called, no invocation row is written, and `last_refreshed_at` stays as it was. Same path as the refresh route. The command runs in its own process, so function-executor limits, the variant cache, the rate-limit windows, and in-flight coalescing apply to that process and are not shared with the Host. Human output is `status`, `last refreshed`, `last error`, one line per snapshot (`<id>: ok` or a status), and one line per binding error. `--json` prints `{ "status", "snapshots", "last_refreshed_at", "last_error_code", "errors" }`. Each snapshot may include `source`: `executed` when this refresh stored it, `cache` when the snapshot was already stored. A full executor queue or a full refresh queue adds `retry_after_seconds`.

**Exit codes:** `0` when every requested binding succeeded; `1` when a binding failed (stdout is still that JSON object with `--json`), or for `artifact.not_found`, `artifact.ambiguous`, `artifact.not_live`, `artifact.content_unavailable`, an unknown binding id, or another error (`{ "error", "code" }` with `--json`).

### `sf artifact query <key>`

```bash
sf artifact query <ownerKey>/<id> --binding <id> [--args <json>] [--if-stale|--no-if-stale] [--project-root <wire id or path>] [--json]
```

Runs one live binding with viewer arguments. The manifest `args` are the defaults. `--args` is a JSON object shallow-merged over them. Omitted `--args` uses the defaults and is the same as `sf artifact refresh` for that binding. Omitted staleness reuses a snapshot that is still inside the TTL. `--no-if-stale` runs the function again. Same path as `POST /api/artifacts/<ownerKey>/<id>/query`. The command runs in its own process, so its cache, rate limits, and in-flight coalescing are not shared with the Host. See [Live artifacts: interaction](artifacts.md#live-artifacts-interaction).

`--json` prints `{ "binding_id", "args_hash", "snapshot", "errors" }`. `snapshot` is `{ "value", "fetched_at", "duration_ms", "status", "error_code", "source" }` or `null`. `source` is `cache` or `executed`. A refused execution adds `retry_after_seconds`. Human output prints the binding, the args hash, the source, and the status. It does not print the argument values or the snapshot value.

**Exit codes:** `0` when the query has no binding error; `1` when it does (stdout is still that JSON object with `--json`), or for `artifact.not_found`, `artifact.ambiguous`, `artifact.not_live`, `artifact.content_unavailable`, an unknown binding, invalid arguments, or another error (`{ "error", "code" }` with `--json`).

List human output puts `LIVE`, `LIVE/fresh`, `LIVE/stale`, `LIVE/error`, or `LIVE/refreshing` in the `STATUS` column. An expired indexed row still shows `expired`.

### `sf artifact origins <key>`

```bash
sf artifact origins <ownerKey>/<id> [--project-root <wire id or path>] [--json]
```

Prints the origins a live HTML artifact has requested, the sha256 of that set, and whether an operator has approved it. Human output groups connect, resource, and base origins. `--json` prints `{ "key", "origins" }`. `origins` is `{ "connect", "resource", "base", "hash", "approved", "approved_at" }`. A static or declarative artifact is `artifact.invalid_shape`.

**Exit codes:** `0` when the record was read; `1` for `artifact.not_found`, `artifact.ambiguous`, `artifact.invalid_shape`, or another error (`{ "error", "code" }` with `--json`).

### `sf artifact approve-origins <key>`

```bash
sf artifact approve-origins <ownerKey>/<id> [--hash <sha256>] [--yes] [--project-root <wire id or path>] [--json]
```

Approves the current origin set. The command prints the origins and asks for confirmation. `--yes` skips the question. With no terminal and no `--yes`, it exits `1` and does not approve (`artifact.confirmation_required`). Inside a stage or agent session (the process environment has a stage-session marker such as `SF_STAGE_WORKER=1` or `STAGEFLOW_RUN_WORKSPACE`), it exits `1` and does not approve, and `--yes` does not override that. The message is `approval is an operator action: refused inside a stage or agent session` (`artifact.operator_only`). `--hash` must be the current set. A different hash is `artifact.origins_mismatch` and the JSON error includes `current_hash`. An empty set is `artifact.invalid_shape` (`no origins to approve`). `--json` on success prints `{ "origins", "approved": true, "approved_at" }`.

**Exit codes:** `0` approved; `1` refused, mismatched, not found, ambiguous, or other error.

### `sf artifact revoke-origins <key>`

```bash
sf artifact revoke-origins <ownerKey>/<id> [--hash <sha256>] [--project-root <wire id or path>] [--json]
```

Deletes one approval when `--hash` is set, or every approval for the artifact when it is omitted. The same session-environment refusal as `approve-origins` applies, including when the command would otherwise succeed. `--json` prints `{ "revoked", "origins" }`.

**Exit codes:** `0` when the artifact was found; `1` for a session refusal, `artifact.not_found`, `artifact.ambiguous`, or another error.

### `sf artifact delete <key>` {#sf-artifact-delete}

```bash
sf artifact delete <ownerKey>/<id> [--project-root <wire id or path>] [--yes] [--json]
```

Deletes a published artifact and every version. Without `--yes`, a terminal asks for confirmation. With no terminal and no `--yes`, the command exits `1` and does not delete. `--json` errors are `{ "error", "code" }` (`artifact.confirmation_required`, `artifact.not_deletable`, `artifact.not_found`, `artifact.ambiguous`).

**Exit codes:** `0` deleted; `1` refused, not found, indexed, ambiguous, or other error.

### `sf artifact read`

Read a run workspace artifact as UTF-8 text (same path rules as MCP `run_files` with `view: artifact`). Does not use the artifact index.

```bash
sf artifact read --run <runId> --path <relPath> [--out <file>]
```

| Flag | Description |
|------|-------------|
| `--run` | Run id (required) |
| `--path` | Run-relative artifact path (as returned in envelope `artifacts[]`). Must be relative, with no `..`, and confined to the run workspace. Denied: any `.pi-agent` path segment, and files named `auth.json`. |
| `--out` | Write contents to a file under cwd (stdout when omitted) |

**Exit codes:** `0` success, `1` error (missing artifact, path escape, denied path).

Example:

```bash
sf artifact read --run "$RUN_ID" \
  --path stages/detect-changes/attempts/1/artifacts/changes.json
```

## `sf skills`

List and install Pi skills under `<git-root>/.pi/skills/` for pipeline stages that bind `skill:`.

```bash
sf skills list
sf skills install --from-path <dir> [--skill-name <name>]
sf skills install --from-zip <url-or-path> [--skill-name <name>] [--checksum sha256:<hex>]
```

| Subcommand | Description |
|------------|-------------|
| `list` | Installed project skills under `.pi/skills/`. Prints TSV `name\tversion\tbin/<name>.mjs` (one line per skill). An empty or missing skills dir prints no lines. |
| `install --from-path` | Copy a local skill tree into `.pi/skills/<name>/` |
| `install --from-zip` | Download or read a zip, locate skill root, copy, then run skill `doctor` |

| Flag | Description |
|------|-------------|
| `--skill-name` | Destination name (default: inferred from path or zip) |
| `--checksum` | Optional `sha256:<hex>` integrity check for zip installs |

Install runs the skill's `bin/<name>.mjs doctor` after copy. Missing or failing doctor exits `1`.

Example (CI):

```bash
sf skills install --from-zip "https://github.com/tt-a1i/archify/releases/download/v2.15.0/archify.zip" \
  --skill-name archify
```

See [CI: Skills in CI](ci.md#skills-in-ci) and [YAML catalog: skill binding](yaml-catalog.md#skill-binding). Durable install in a container is [docker exec / image bake](docker.md#cli-via-docker-exec); harnesses prefer run-scoped `start_run.skills` when that lands ([MCP decision table](mcp.md#cli-only-capabilities-decision-table)).

## `sf browser`

Manage saved browser logins (profiles) used by stages with a `browser` field. Output never shows profile paths or cookie values.

```bash
sf browser profiles [--json]
sf browser status <name> [--json]
sf browser check <name> --url <url> --logged-in <glob> [--logged-out <glob>]... [--headless] [--json]
sf browser login <name> --url <login-url> --logged-in <glob> [--timeout-sec <n>] [--json]
sf browser clear <name> [--yes] [--json]
sf browser unpin <name> [--json]
```

| Subcommand | Description |
|------------|-------------|
| `profiles` | Lists profiles. Text is TSV `name\tlast_used\tsites\tlogin_where\tpin` (`never` / `-` when unknown; `pin` is `pinned:learned` or `pinned:config` when the profile uses your own Chrome). JSON: `{ "profiles": [ { "name", "last_used", "sites", "login_where": "host_browser" \| "own_chrome" \| null, "last_login_at", "last_verified_at", "pinned": { "by", "reason", "at" } \| null, "in_use": { "run_id", "stage_id", "live" } \| null } ] }`. Never cookies or paths. |
| `status` | Shows whether the profile exists, who holds its lock (run and stage), and whether a browser session is open. JSON: `{ "name", "exists", "locked", "lock": { "run_id", "stage_id", "live" } \| null, "session_open" }`. |
| `check` | Opens `--url` with the profile the same way a stage does and prints the Host-computed result. JSON: `{ "logged_in": true \| false \| null, "url", "state": "logged_in" \| "logged_out" \| "unknown" }`. Closes the session after. The profile must exist. |
| `login` | Opens a visible window on `--url` and waits until the page address matches `--logged-in`, the timeout passes (default 300 s), the window is closed, or you press Ctrl-C. Then closes the session so the login is saved. Creates the profile if it is new. Needs a screen. |
| `clear` | Closes any open session and deletes the profile. Asks to confirm on a terminal. Without a terminal it needs `--yes`. This removes the Host's copy only; it does not sign you out on the site. |
| `unpin` | Forgets the Host's learned "use the operator's Chrome" pin for a profile, so its stages try the Host's own browser again. Refuses a profile pinned in Host config (`browser.profile_hosts`) and a profile that is not pinned. JSON: `{ "unpinned": true, "name", "profile" }`. |

| Flag | Description |
|------|-------------|
| `--logged-in` | Glob for addresses that mean logged in. `*` matches any text. |
| `--logged-out` | Glob for addresses that mean logged out. Repeatable. Wins over `--logged-in`. |
| `--headless` | `check` only: no visible window. |
| `--yes` | `clear` only: skip the confirmation. |
| `--timeout-sec` | `login` only: how long to wait. |

`check`, `login`, and `clear` take the profile lock. If a live run holds the profile they stop with exit `2`. Locks left by dead runs or dead CLI calls are reclaimed.

| Exit | Meaning |
|------|---------|
| `0` | Success. For `check`: logged in. |
| `1` | Error: bad usage, missing profile, no screen for `login`, cancelled or unconfirmed `clear`. |
| `2` | Profile is in use by a live run. |
| `3` | `check`: logged out. |
| `4` | `check`: unknown (patterns could not decide). |
| `5` | `login`: not completed (timeout or window closed). |
| `130` | `login`: stopped with Ctrl-C. |

With `--json`, errors print `{ "error", "code" }` on stdout with the same exit codes. Codes: `not_found`, `profile_busy`, `confirmation_required`, `open_failed`, `invalid_profile_key`, `error`.

## `sf validate`

Validate catalog YAML (pipelines, their stages, tasks, and eval files).

```bash
sf validate [--pipeline <path>] [--task <path>] [--strict] [--json]
```

With no flags, validates **all pipelines and tasks** declared in `stageflow.yaml` (manifest-all), including each pipeline’s stages (`uses:` / `include:`).

| Flag | Description |
|------|-------------|
| `--pipeline` | Validate that pipeline file and its stages (`uses:` / `include:` transitively). Does not validate all tasks. |
| `--task` | Validate that task file only |
| `--strict` | Promote manifest warnings (`catalog.manifest_missing`, `catalog.empty_catalog`) to errors. Does not promote `catalog.legacy_yaml`, `pipeline.model_applies`, or `pipeline.route_all_gated`. Validate can pass (`ok: true`, exit 0) with warnings > 0. |
| `--json` | Machine-readable findings |

Use at most one of `--pipeline` or `--task`. The CLI rejects both.

**Exit codes:** `0` pass, `1` fail. Validate never exits `2` — no waiting state.

A pipeline, stage, or agent that names a function is checked against the project's `functions/` catalog (`functions/<id>.function.yaml`, `functions/<id>.function.yml`, or `functions/<id>.function.js`). Validate fails when no valid definition exists for that id, the kind does not match the attachment (a routing function on a tool slot, a tool on a check), a capability the function declares is not granted on the attachment, or two marked files claim the same id (`function.format_conflict` across YAML and JS, `function.id_conflict` within one format family). The other finding codes are `function.missing`, `function.kind_mismatch`, `function.under_granted`, `function.grant_not_requested`, `function.invalid`, `function.routing_requires_route` when a stage names a routing function but has no `route`, and `function.routing_conflicts_with_if` when one stage has both a routing function and route `if`. There is no `sf functions` create command; author a marked file under `functions/` or use the [function MCP tools](mcp.md#function-tools). Console and MCP create default to `*.function.js`.

Does not prove provider auth or checkout paths.

Example:

```bash
sf validate --strict --json
```

## `sf eval` {#sf-eval}

Validate, run and inspect [evals](evals.md). Like `sf run` and `sf runs`, `sf eval` is an HTTP client of the shared global Stageflow service (auto-started if nothing is listening), except `validate` and `engine`, which run locally.

```bash
sf eval list [--json]
sf eval show <id|path> [--json]
sf eval validate [<id|path>] [--json] [--strict]
sf eval run <id|path> [--repeats <n>] [--judge <model>] [--model <id>] [--user-model <model>] [--allow-real-tools] [--max-cost <usd>] [--case <id> ...] [--tag <tag> ...] [--label <text>] [--no-wait] [--json]
sf eval runs [<evalId>] [--json]
sf eval runs show <evalRunId> [--json]
sf eval runs cancel <evalRunId>
sf eval runs delete <evalRunId>
sf eval sort <evalRunId> [--classifier auto|jev|judge] [--limit <n>] [--resort] [--json]
sf eval calibrate <evalId> <graderId> [--split all|dev|held_out] [--max-cost <usd>] [--stability] [--json]
sf eval suggestions <evalRunId> [--status pending|accepted|dismissed] [--json]
sf eval compare <evalRunIdA> <evalRunIdB> [--json]
sf eval datasets [--json]
sf eval engine status [--json]
sf eval engine install
```

`<id|path>` is an eval id (the filename stem of `*.eval.yaml`) or a path to the file (anything containing `/` or `\` or ending in `.yaml`). Every subcommand also accepts `--project-root <id-or-path>` to pick the catalog project (default: the current directory). `--help` prints the usage and exits `0`; a usage error prints it and exits `1`.

| Subcommand | Role |
|------------|------|
| `list` | One line per eval: `id`, status, valid or invalid, last pass rate, target |
| `show` | The eval's YAML (`--json`: the full eval detail with findings) |
| `validate` | Runs the eval and dataset checks locally. No Host, no model calls, free. See [YAML catalog: Evals](yaml-catalog.md#eval-validation-findings) |
| `run` | Starts an eval run and, unless `--no-wait`, waits for it and prints the outcome |
| `runs` | Lists eval runs (newest first), shows one, cancels one or deletes one |
| `compare` | Compares two runs of the same eval; `a` is the baseline, `b` the candidate |
| `datasets` | One line per dataset: `id`, format, cases, path |
| `engine status` | Whether the eval engine is installed, its version, the pinned version and the Node check |
| `engine install` | Installs the pinned engine (needs Node 22.22.0 or newer and network). Not available with `--json` |

### `sf eval validate`

With no argument, validates every eval in the catalog (`catalog.evals`, default `evals/`), including its dataset and target. With one argument, validates that eval. It uses the same output as `sf validate`: findings with `severity`, `code`, `file`, `message` and `category`, or `--json` for the machine-readable result.

**Exit codes:** `0` no errors, `1` errors (or, with `--strict`, warnings that `--strict` promotes) or an eval that cannot be found.

### `sf eval run`

| Flag | Description |
|------|-------------|
| `--repeats <n>` | Executions per case (a positive integer; the allowed range is 1 to 10) |
| `--judge <model>` | Judge model for rubric graders |
| `--model <id>` | Replace the stage's model for this run. For an agent eval, replaces the agent's model |
| `--user-model <model>` | Agent evals: the model that plays the user in `simulated` scenarios. Must be an `anthropic/…`, `openai/…` or `openrouter/…` model |
| `--allow-real-tools` | Agent evals: your consent, for this run only, to an eval whose `conversation.tools` is `real`. Has no effect on other policies |
| `--max-cost <usd>` | Cost limit in USD (a positive number) |
| `--case <id>` | Run only this case. Repeat the flag for several |
| `--tag <tag>` | Run only cases with this tag. Repeat the flag for several. Cannot be combined with `--case` |
| `--label <text>` | Free-text label (up to 80 characters) |
| `--no-wait` | Print the run id and return at once. The run continues on the Host |
| `--json` | Machine-readable output |

Overrides are recorded in the run's config snapshot. A run costs real money (stage calls plus judge calls; for an agent eval, agent turns, simulator calls and judge calls), bounded by the cost limit.

**Real tools.** When the effective tool policy of an agent eval is `real` and `--allow-real-tools` is missing, the command exits `1` without starting a run: `EVAL_REAL_TOOLS_NOT_CONFIRMED: … Re-run with --allow-real-tools to confirm.` (`--json`: `{ "ok": false, "code": "EVAL_REAL_TOOLS_NOT_CONFIRMED", "message": … }`). With the flag, a `real` eval starts and prints `Warning: real tools can change files and call services from this machine.` to stderr. The eval file must also carry `conversation.allow_real_tools: true`. The safer-only overrides for `tools` and `approvals` are API and MCP fields; there is no CLI flag for them. Only one eval run is active per Host.

While waiting, a terminal prints progress (`n/N results, $cost`) to stderr. **Ctrl+C cancels the run** on the Host (completed results are kept) and prints the final outcome.

The outcome is one of `passed`, `below_threshold`, `failed`, `cancelled` or `budget_stopped`. With `--json` the document is:

```json
{
  "outcome": "below_threshold",
  "eval_run_id": "er_4f1c9a02b7d3",
  "eval_id": "critique-sample",
  "pass_rate": 0.75,
  "pass_rate_ci": { "low": 0.52, "high": 0.98 },
  "threshold": 0.8,
  "results": { "executed": 16, "passed": 12, "errored": 0 },
  "reliability": 0.625,
  "cost_total": 0.2312,
  "fingerprint": "9b41c0aa",
  "url": "http://127.0.0.1:3847/#/evals/critique-sample/runs/3"
}
```

For an **agent eval** the document also carries `target_kind: "agent"`, `agent_id`, `agent_revision`, `mean_turns`, `mean_tool_calls` and `tools_policy` (the effective tool policy). Stage documents do not have these keys. In human output the same facts print as two extra lines. See [Evals: Evals for agents](evals.md#evals-for-agents).

`pass_rate`, `pass_rate_ci`, `threshold` and `reliability` are `null` when not available (for example no executed results, fewer than two cases, or one repeat). With `--no-wait --json` the document is `{ "eval_run_id", "status" }`. An invalid eval prints the same findings as `sf eval validate` (human or `--json`) and exits `1`.

**Exit codes:** `0` the run completed and passed (pass rate at or above the threshold); `1` anything else: below threshold, failed, cancelled, stopped by the cost limit, an invalid eval, a missing engine or a Host error. `sf eval run` never exits `2`.

Errors with `--json` are `{ "error", "code"?, "status"? }` on stdout, with exit `1`. Without `--json`, errors go to stderr as `CODE: message`. See [Evals: Troubleshooting](evals.md#troubleshooting) and [CI: evals](ci.md#evals-in-ci).

### `sf eval runs`, `compare`, `datasets`

`sf eval runs` prints one tab-separated line per run: eval id, `#run_number`, status, pass rate, cost, `eval_run_id`. Filter by eval id. `sf eval runs show` prints the run's id and status, the reason when it stopped early, pass rate, progress, cost and fingerprint; with `--json` it is the full run detail (status, progress, stats, config snapshot, per-grader summary). `cancel` and `delete` print one line and have no `--json`. `sf eval compare --json` and the default output are the comparison document (verdict, per-grader and per-case changes, stage diff, warnings). `sf eval datasets` lists dataset files with their case counts.

### `sf eval calibrate`

`sf eval calibrate <evalId> <graderId>` re-judges the stored outputs of results you labeled for one `rubric` or `goal_reached` grader and prints the label count, agreement, Cohen's kappa, pass and fail recall, the confusion counts, warnings and each disagreement (case, your verdict, the judge's, its reason). No stage runs; it costs one judge call per label, capped by `--max-cost` (default 1). `--stability` judges each output three times and prints the flip rate (about three times the cost). Label results in the console first. Exit `1` for `EVAL_CALIBRATION_NO_LABELS`, `EVAL_RUN_ACTIVE`, an unknown grader or bad usage. See [Evals: Check the judge against your labels](evals.md#calibrate-judge).

### `sf eval sort`, `suggestions`

`sf eval sort <evalRunId>` sorts the failed and errored results of a finished run into suggested buckets and failure types. It is manual only, sends each failed result to TypeSafe Jev or the run's judge model (see [Evals: Sort failures automatically](evals.md#sort-failures)), and tags nothing. `--classifier` is `auto` (default), `jev` or `judge`; `--limit` caps results sorted (default 200); `--resort` also re-sorts results that already have a pending suggestion. It prints a summary line (sorted, skipped, failed, classifier and model, sorting cost) then one tab-separated line per new suggestion: case id, `#repeat`, bucket, failure type, confidence, status. `--json` prints the API document. `sf eval suggestions <evalRunId>` lists them (`--status` filters) and ends with the counts per bucket and status. Exit `0` on success, `1` on any error (`EVAL_RUN_ACTIVE`, `EVAL_CLASSIFIER_UNAVAILABLE`, an unknown run, bad usage); see [CI](ci.md#sorting-failures-in-ci). Accept or dismiss suggestions in the console or with the API.

For agent evals, `sf eval show` first prints `Agent <id> r<revision> (<model>)` and the conversation settings; `sf eval runs show` prints the agent, the conversation settings from the snapshot, and `mean turns` and `mean tool calls`. `sf eval compare` of two agent runs adds an `agent_diff` (changed definition keys and an instructions line diff) in place of `stage_diff`; runs of different targets fail with `EVAL_COMPARE_MISMATCH`. There is no `sf eval new`: write agent evals in the console or by hand.

### `sf eval engine status`

```json
{ "installed": true, "version": "0.124.0", "pinned": "0.124.0", "node": "22.22.0", "node_ok": true, "install_command": "sf eval engine install" }
```

Exit `0` whether or not the engine is installed. `sf eval engine install` exits `0` on success (`Installed promptfoo 0.124.0`, or "already installed") and `1` with `EVAL_NODE_TOO_OLD` or an install error.

## `sf telemetry`

Read or change anonymous product telemetry consent in `$STAGEFLOW_HOME/telemetry.json` ([Product telemetry](telemetry.md): off by default, Host-only emission, no content). Uses the same consent file as Settings → Privacy & telemetry; does not require a running Host and does not send network traffic. There is no MCP tool for consent — use this command or the console.

```bash
sf telemetry status [--json]
sf telemetry on [--json]
sf telemetry off [--json]
```

`status` prints enabled state, stored preference, lock reason (with the env variable that caused it: `DO_NOT_TRACK`, `STAGEFLOW_TELEMETRY=0`, or `CI=true`) and Install ID. `on` and `off` persist the choice unless locked. Locked `on` / `off` exit `1` with `Telemetry consent is locked (<cause>)`. `--json` on `status`, `on`, and `off` prints one JSON object of the consent state.

## `sf update`

Check for a newer stable release, apply it, or roll the last update back. End-to-end behaviour, install methods, and privacy: [Updates](updates.md).

```bash
sf update --check [--json]
sf update [--yes] [--json]
sf update --rollback [--yes] [--json]
```

`--check` prints the current version, the latest stable version, and the install method. When a Host is running for this data directory, it uses `POST /api/update/check`. Otherwise it checks the registry directly. Exit `0` when up to date, `10` when an update is available, `11` when checks are disabled, `1` on a check error. With `--json`, prints one JSON object matching the Host `GET /api/update` shape (`current`, `latest`, `available`, `kind`, `installMethod`, `capability`, `nodeOk`, `enginesNode`, `releases`, `checkedAt`, `lastCheckError`, `checksEnabled`, `checksDisabledReason`).

Without `--check`, `sf update` applies the latest stable version:

- **Host running** for this data directory: `GET /api/update/preflight`, then `POST /api/update/apply` with `{ "version", "confirm" }` both set to that version. The command prints blockers and warnings, then follows `GET /api/update` until the outcome is terminal. While the Host restarts and that route is briefly unreachable, it polls `GET /livez` and continues.
- **Host down, install can update itself** (`capability.kind` is `auto`): takes the same database backup the Host uses (`includeMigratedDatabases`, no credentials, no artifact bytes), then runs the standalone updater in-process with `restart: false`. Install and verify still roll back (reinstall the previous version, then `sf restore`) on failure. The Host is not restarted. The output tells you to start it with `sf ui` or `sf mcp`.
- **Any other install:** prints the pinned command text from the status and exits `12`. Nothing is installed and no backup is written.

`--yes` skips the confirmation prompt. If stdin is not a terminal and `--yes` is absent, the command refuses with a clear message and a non-zero exit. It does not wait for input.

`--rollback` restores the newest update journal that has a backup and a terminal outcome of `succeeded`, `rolled_back`, or `failed_manual`. It reinstalls that journal's `fromVersion` and restores its backup through the same updater (`action: "rollback"`, `restart: false`). It warns that runs and changes since that update will be lost. If a Host is running for this data directory, it refuses and tells you to stop the Host. It does not stop the Host. With no update backup, it refuses and changes nothing.

`--json` on apply or rollback prints one object on stdout. Progress lines go to stderr. Fields:

| Field | When |
|-------|------|
| `ok` | `true` when the apply succeeded or the rollback finished |
| `exitCode` | The process exit code |
| `outcome` | `succeeded`, `rolled_back`, `failed_manual`, `cancelled`, `failed`, `interrupted`, or `up_to_date` |
| `code` | Failure or refusal code, or `null` |
| `step` | Journal step for a finished updater run |
| `updateId` | Update directory id |
| `fromVersion`, `toVersion` | Versions recorded for the apply or rollback |
| `backupPath` | Backup archive, when one was taken or restored |
| `installMethod` | Detected install method |
| `hostStart` | `sf ui` after a Host-down install that did not restart the Host |
| `commands` | Pinned command list when the exit is `12` (`id`, `text`) |
| `reason` | Why the install is not automatic, when the exit is `12` |
| `blockers`, `warnings` | Preflight items when apply is refused before it starts |
| `message` | Refusal text (`confirmation_required`, `host_running`, `update_no_backup`) |

Exit codes for apply and rollback are in [CI / exit codes](ci.md#sf-update-apply-and-rollback).

## `sf doctor`

```bash
sf doctor [--json] [--pipeline <path>] [--strict]
```

Operator preflight: shared `/readyz` checks (store, home, migrations, git), plus bash, Node, credentials presence/source (non-empty `STAGEFLOW_PROVIDER_*_API_KEY` / `_FILE`), TLS CA path existence, free disk, and `.mcp.json` commands on PATH. The published artifact store check opens with how many **published** artifacts (store-backed versions only) and versions are on disk, optionally how many indexed stage artifacts are in the catalog (`origin = indexed`; omitted when zero), then the byte size under `artifacts/`. It reports every drift class it finds (hash mismatch, missing content, orphan directory, stale staging), each with a count and up to five example paths. A separate line, `search index: N artifacts pending`, is the number of artifacts whose body text is not indexed yet. With `--pipeline`, also diffs that pipeline's `requires:` / `secrets:` / stage MCP against the toolchain manifest and curated stage env (same check as MCP `validate` with `preflight: true` / `start_run`). With `--pipeline`, stages that declare [`channels:`](channels.md) also get a live check of each connection (it never sends a message); a failure is `channel_check_failed` with the connection and reason. `--strict` treats `unknown_version` as failure. Exits non-zero when any check is `fail`.

The update section reads the cached release-check file and the latest update journal on disk (no network): `update_install` (detected install method and one-click vs manual capability), `update_available` (whether a newer stable version was cached), and `update_interrupted` (when a prior update stopped mid-way, with the step reached, versions, backup path, and recovery instructions). With `--json`, the same data is in the top-level `update` object alongside `checks`.

**Never use `sf doctor` as a container `HEALTHCHECK`.** Use `GET /livez` for liveness; doctor is a human/CI preflight tool.

## `sf graph`

Print a definition-time view of how a pipeline graph is wired, before any run. It does not require `sf ui`, does not start the operator console, and renders no HTML or mermaid — the default output is a plain, 80-column, box-drawing ASCII diagram built from the same resolved DAG that `sf validate` / `sf run` use.

```bash
sf graph --pipeline <path> [--json]
```

| Flag | Description |
|------|-------------|
| `--pipeline` | Filesystem path to the pipeline YAML (mirrors `sf validate --pipeline`). Required. |
| `--json` | Dump the resolved `ResolvedPipelineDag` as JSON instead of the terminal diagram. |

The diagram renders: stages as nodes (in dependency order), the `entry: true` stage marked with `▶`, a Clone Chain emitter's outgoing edge labeled `child~N (mode)` (one child node, not N instances), and a `{ type: loop }` as a separate `↩ loop ×N → <target>` return cue rather than a reverse DAG edge.

**Exit codes:** `0` success, `1` failure (missing/invalid `--pipeline`, unknown flag, unresolved pipeline).

Example:

```bash
sf graph --pipeline examples/feature-loop/feature-loop.pipeline.yaml
```

```text
▶ decompose   entry · clone 8 (parallel)
   │
   ▼ child~8 (parallel)
  plan
   │
   ▼
  align   clone 8 (sequential)
   │
   ▼ child~8 (sequential)
  implement
   │
   ▼
  verify
   │
   ▼
  review
   │
   ▼
  address-feedback
   ↩ loop ×2 → review   (wait_for_human)
   │
   ▼
  publish   replay_safe: false
```

`--json` prints the resolved DAG verbatim (the same object `loaded.dag` exposes internally):

```bash
sf graph --pipeline examples/feature-loop/feature-loop.pipeline.yaml --json
```

Harnesses should use MCP `read_pipeline` with `view: dag` / `get_run` instead of `sf graph`. In containers this command is [docker exec–only](docker.md#cli-via-docker-exec) — see [MCP — CLI-only capabilities](mcp.md#cli-only-capabilities-decision-table).

## `sf migrate-yaml` {#sf-migrate-yaml}

For catalogs that still use pre-`io` field names: convert legacy YAML (`payload_schema`, `pre_emit_checks`, `completion`, `recovery`, `clone_input_schema`) to target YAML (`io`, `verify`, `on_verify_fail`). Dry-run is the default. Does not rewrite `.stageflow` snapshots. Still reads legacy YAML when `STAGEFLOW_LEGACY_YAML=0`.

Converts **contract keys only** (`payload_schema` / `pre_emit_checks` / `completion` / `recovery` / `clone_input_schema` → `io` / `verify` / `on_verify_fail`). It does **not** rewrite `needs` / `fork` / `feedback_loop` / `route_select` / `allow_none`. Those fail load until rewritten to `route` / `entry` / `{ type: loop }`. See [Upgrading older catalogs](yaml-catalog.md#upgrading-older-catalogs) (wiring subsection).

```bash
sf migrate-yaml [path] [--root <path>] [--write] [--json] [--force]
```

| Flag | Description |
|------|-------------|
| positional path / `--root` | Pipeline, stage, task, or catalog root. Use at most one. Default: current directory. |
| `--write` | Apply planned writes atomically. Omit for dry-run. |
| `--json` | Machine-readable plan (`ok`, `write`, `planned`, `written`, `skipped`, `errors`) |
| `--force` | Overwrite files that have uncommitted git changes, or files outside a git checkout |

Dry-run lists planned writes and prints `Dry-run; pass --write to apply.` `--write` without `--force` refuses dirty git paths and paths outside a git checkout. `--write` applies the full plan or leaves the catalog unchanged. Files already on the target dialect are skipped. Mixed-key files are not rewritten; `sf validate` still errors. Idempotent: apply then apply again is a no-op.

**Exit codes:** `0` success, `1` fail.

Example:

```bash
sf migrate-yaml examples/hello-world --json
sf migrate-yaml examples/hello-world --write
```

See [CI / headless](ci.md) for `catalog.legacy_yaml` (not promoted by `--strict` this release). Not available over MCP — [docker exec / laptop only](docker.md#cli-via-docker-exec); [decision](mcp.md#cli-only-capabilities-decision-table).

## `sf ui`

Start the operator console and MCP endpoint (sessions are the MCP product default).

```bash
sf ui [--host <addr>] [--port 3847] [--no-open] [--mcp-stateless]
```

| Flag / env | Description |
|------------|-------------|
| `--host` / `STAGEFLOW_BIND` | Listen address (IPv4/IPv6 literal, `0.0.0.0`, or `::`). Default `127.0.0.1`. Flag wins over env. Rejects hostnames. |
| `--no-open` / `STAGEFLOW_NO_OPEN` | Skip opening a browser. Flag wins over env. Truthy env is any value except `""`, `0`, and `false`. |
| `--port` | TCP port (default `3847`) |
| `--mcp-stateless` / `STAGEFLOW_MCP_STATELESS=1` | Disable MCP sessions (test/debug) |

Prints:

- Operator console URL (default `http://127.0.0.1:3847`; wildcard binds advertise loopback)
- MCP endpoint URL (`…/mcp`)
- When this start minted a control token: `Control token: <token>` and `Control token file: <path>`, including when stdout is not a terminal. A reused file prints the path only. The detached service child does not print the value. Neither line is printed when you set `STAGEFLOW_CONTROL_TOKEN` or `_FILE`, or when generation is off. Generation is off unless `require_control_token: true` is set in `$STAGEFLOW_HOME/config.yaml` or `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1`. A reusable file is mode `0600` and owned by you. File permissions are not checked on Windows.

Opens the default browser unless `--no-open` / `STAGEFLOW_NO_OPEN` is set. Prefer **`sf mcp`** as the headless / container entrypoint; `--no-open` only makes `sf ui` usable without a browser.

Process runs until interrupted (SIGTERM/SIGINT). Catalog browse uses **seeded ∪ registered** roots under the global durable store (`$STAGEFLOW_HOME`, default `~/.stageflow/`). `sf ui` registers the directory it was started in, so that project's `stageflow.yaml` (including `workshop`) is browsable. `sf mcp` does not register its start directory. See [Data directory](data-directory.md), [Workshop Author](workshop.md), and [MCP — catalog roots](mcp.md#catalog-roots-and-project_root).

On first SIGTERM/SIGINT the Host drains: stop accepting new starts, signal active stage process groups, mark remaining stages `interrupted`, checkpoint and close SQLite, then exit. Default grace is `STAGEFLOW_SHUTDOWN_GRACE_MS=8000` (pair with compose `stop_grace_period`). Host exit codes and related env vars: [CI Host lifecycle](ci.md#host-lifecycle-sf-ui--sf-mcp).

`--mcp-stateless` / `STAGEFLOW_MCP_STATELESS=1` is a test/debug escape hatch that disables MCP sessions. See [MCP](mcp.md).

**Access control.** Control tokens are off unless you set `STAGEFLOW_CONTROL_TOKEN` / `_FILE` (or a named token), or turn generation on with `require_control_token: true` in `$STAGEFLOW_HOME/config.yaml` or `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1`. When generation is on and `STAGEFLOW_CONTROL_TOKEN` and `_FILE` are unset, `sf ui` and `sf mcp` reuse `$STAGEFLOW_HOME/control-token` when it is a regular `0600` file owned by the current user and the token is valid. A missing or unusable file (mode `0644`, a symlink, or another owner) is replaced only after listen succeeds, so a failed bind does not change the file a live Host is using. A second start that finds a Host already answering the port prints `Stageflow is already running at http://127.0.0.1:<port>`, the console URL and the token file, opens the console signed in (`sf ui`), and exits 0 without writing the file. Another program, a Host using another data directory, or an older Stageflow Host on the port exits 1 with a message that names which. Stop an older Host before you upgrade. The CLI reads that file when generation is on and `STAGEFLOW_CONTROL_TOKEN` is unset. When a token is configured, a request with no `Authorization` is `401`. `/livez` and `/readyz` stay open, as do `/api/auth-hint` (the token file path, loopback callers only; any caller learns when the token is not in a file: `source: "env"` for `STAGEFLOW_CONTROL_TOKEN`, `"operator"` for tokens passed to `createHost`) and `/api/console-login` (the one-time code exchange, loopback callers only). An `Origin` header must match the `Host` header's host and port (missing ports are 80 for http and 443 for https). Requests with no `Origin` stay allowed. `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` is an explicit opt-in to start a non-loopback bind with no token. The shipped Compose file sets it and leaves generation off. It publishes `127.0.0.1:3847:3847`; the process inside binds `0.0.0.0`. Do not set the opt-in when the port is reachable beyond this machine. `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` in the environment wins over it: the Host then generates the token. See [MCP — access control](mcp.md#access-control).

Run **either** `sf ui` **or** `sf mcp` at a time — both bind the same default port (`3847`) on the shared global service. A second start on that port exits 0 when this Host is already up, and 1 when the port belongs to something else. A second Host on another port or address with the same `STAGEFLOW_HOME` is refused: the running Host holds `$STAGEFLOW_HOME/host.lock`. `sf run` / `sf run-stage` / mutating `sf runs` verbs also auto-start this service headlessly if nothing is listening yet, so starting `sf ui` first avoids racing a later headless auto-start for the port.

## `sf mcp`

Start an MCP-only HTTP host (no operator console UI, no browser open). Preferred headless / container entrypoint.

```bash
sf mcp [--host <addr>] [--port 3847] [--mcp-stateless]
```

Same `--host` / `STAGEFLOW_BIND`, port, MCP session, and access-control rules as `sf ui` (`--no-open` is not accepted here). Prints the MCP endpoint URL (default `http://127.0.0.1:3847/mcp`). Also serves the console REST API (no static assets) and `GET /api/health`. Same global durable-root store and seeded ∪ registered catalog semantics as `sf ui`, including the same SIGTERM/SIGINT drain and Host exit codes. Sessions are the default; `--mcp-stateless` / env as above. See [MCP](mcp.md).

## `sf providers`

Manage Pi model provider authentication.

```bash
sf providers list
sf providers status [--provider <id>]
sf providers detect
sf providers source [get | set sf_owned]
sf providers login <providerId> [--type api_key|oauth] [--api-key-env <VAR>]
sf providers logout <providerId>
```

| Subcommand | Description |
|------------|-------------|
| `list` | Available providers and auth capabilities |
| `status` | Configured/disconnected state per provider |
| `detect` | Credential binding |
| `source get` | Show credential storage mode |
| `source set sf_owned` | Pin storage mode |
| `login` | API key (prompt or env var) or OAuth flow |
| `logout` | Remove stored credentials for a provider |

Raw `--api-key` on the command line is **not** supported; use a prompt or `--api-key-env`.

Container Hosts should prefer boot env / `*_FILE` for API keys ([Providers](providers.md#non-interactive-host-boot-credentials)). OAuth remains [docker exec–only](docker.md#cli-via-docker-exec). See [Providers](providers.md) and [MCP — CLI-only capabilities](mcp.md#cli-only-capabilities-decision-table).

## `sf a2a`

Inbound A2A: let other agents invoke your published pipelines over JSON-RPC. See [A2A](a2a.md) for the full reference and walkthrough.

```bash
sf a2a status | enable [--public-url <url>] | reload
sf a2a caller list | create <id> | revoke <id>
sf a2a publication list | create <file> | edit <id> <file> | remove <id>
sf a2a validate [--config <path>]
sf a2a list [--config <path>]
sf a2a add-caller <id> [--config <path>] [--token-env <NAME>]
```

| Subcommand | Description |
|------------|-------------|
| `status` | A2A state, config file, agent card URL and the last reload, from the running Host |
| `enable` | Turn A2A on with no callers or publications (needs `--public-url` or `STAGEFLOW_PUBLIC_URL`) |
| `reload` | Load the configuration file again; a failure keeps the configuration in use |
| `caller create` | Create a caller and print its token once; the Host stores only the SHA-256 digest |
| `caller revoke` | Revoke a caller and remove it from every publication |
| `publication create` / `edit` / `remove` | Publish a pipeline to chosen callers from a YAML or JSON body, change it, or stop publishing it |
| `validate` | Load and check a publication config; prints the resolved publications as JSON |
| `list` | Same check, plus a reminder to run `sf a2a reload` |
| `add-caller` | File-based: writes the caller's `id` and `token_env` name into `a2a.yaml` and prints a token to export. A running host reads `token_env` only at startup |

The first group talks to the running Host (started for you if none is running) and takes effect with no restart. `--json` prints the API response. A command gives up with an error after 30 seconds without an answer from the Host (a change may still have been applied; check with `sf a2a status`). `--config` defaults to the A2A file the Host would find: `STAGEFLOW_A2A_CONFIG`, else `<project-root>/a2a.yaml`, else `$STAGEFLOW_HOME/a2a.yaml`.

In a container the Host-API commands work from `docker exec` as well as through the [management API](a2a.md#management-api) with a control token. See [MCP — CLI-only capabilities](mcp.md#cli-only-capabilities-decision-table) and [A2A](a2a.md).

## Internal: `sf internal run-stage`

Used by the runtime to execute a single stage in a worker process. Not intended for direct use.

## Environment variables (selected)

| Variable | Purpose |
|----------|---------|
| `SF_STORE` | Must be `sqlite` (default) |
| `STAGEFLOW_MAX_CONCURRENT_RUNS` | Soft max parallel **active** runs (full slots queue via `STAGEFLOW_MAX_QUEUED`; see [CI concurrency env vars](ci.md#concurrency-env-vars)) |
| `STAGEFLOW_MAX_QUEUED` | Admission queue depth; when full, start returns `busy_capacity` |
| `STAGEFLOW_MIN_FREE_DISK_BYTES` | Optional free-disk admission floor (bytes or `N%`). Unset → disabled |
| `STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN` | Stage concurrency per run |
| `STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES` | Stage worker process cap (also in [CI / headless](ci.md)) |
| `STAGEFLOW_STAGE_EXECUTION` | Stage execution: `inprocess` (default; Pi loop in the Host with the curated stage environment and Host-held model credentials; **no crash or memory isolation**; Claude and `cursor/...` stages still use a worker) or `process` (deprecated, kept for one release; one worker child process per stage; set it and restart the Host to switch back) |
| `STAGEFLOW_LEGACY_YAML` | Only if you still have pre-`io` catalogs: load adapter for legacy authoring keys (on by default). Set `0` to reject legacy authoring keys; [`sf migrate-yaml`](#sf-migrate-yaml) still reads legacy |
| `STAGEFLOW_MCP_STATELESS` | Disable MCP sessions (test/debug); same as `--mcp-stateless` |
| `STAGEFLOW_BIND` | Listen address for `sf ui` / `sf mcp` (overridden by `--host`) |
| `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND` | Set to `1` to start a non-loopback bind with no control token. Explicit opt-in; leave unset when the port is reachable beyond this machine. `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` wins over it |
| `STAGEFLOW_NO_OPEN` | Skip browser open for `sf ui` (overridden by `--no-open`) |
| `STAGEFLOW_ALLOWED_HOSTS` | Comma-separated Host/Origin allow-list (loopback always allowed); reject `*` |
| `STAGEFLOW_REQUIRE_CONTROL_TOKEN` | `1` turns on control-token generation (`require_control_token` in `$STAGEFLOW_HOME/config.yaml` does the same). Off by default. Env wins over the file |
| `STAGEFLOW_CONTROL_TOKEN` / `_FILE` | Drive-scoped bearer token (min 32 chars); `caller_id` `default`. Setting one turns bearer auth on. When generation is on and this is unset, Host start writes `$STAGEFLOW_HOME/control-token` and prints it once. The CLI reads that file only when generation is on |
| `STAGEFLOW_CONTROL_TOKEN_<NAME>` / `_FILE` | Named drive token (`caller_id` = lowercased `NAME`; not isolation — any drive token can access any run) |
| `STAGEFLOW_READ_TOKEN` / `_FILE` | Read-scoped bearer (`caller_id` `default`; singular — no `READ_TOKEN_<NAME>`) |
| `STAGEFLOW_READ_TOKEN` / `_FILE` | Read-scoped bearer token (GET/HEAD `/api/*` only) |
| `STAGEFLOW_REQUEST_TIMEOUT_MS` | HTTP request receive timeout (default `60000`) |
| `STAGEFLOW_MAX_CONNECTIONS` | `server.maxConnections` (default `256`) |
| `STAGEFLOW_ACTIVITY_TEXT_LIMIT` | Transcript text truncation |
| `STAGEFLOW_CURSOR_EXTENSION` | Path to Cursor Pi extension |
| `STAGEFLOW_OPERATOR_CWD` | Operator checkout root for skill resolution in CI |
| `STAGEFLOW_OPERATOR_AGENT_DIR` | Pi agent directory for user/runner skills in CI |
| `STAGEFLOW_A2A_CONFIG` | Explicit path to `a2a.yaml`, overriding auto-discovery at `<project-root>/a2a.yaml` and `$STAGEFLOW_HOME/a2a.yaml`. See [A2A](a2a.md) |
| `STAGEFLOW_SHUTDOWN_GRACE_MS` | Host SIGTERM/SIGINT drain budget (default `8000`); pair with compose `stop_grace_period` — see [CI Host lifecycle](ci.md#host-lifecycle-sf-ui--sf-mcp) |
| `STAGEFLOW_LOG_FORMAT` | Host log format: `json` or `pretty` (TTY default pretty, else json) |
| `STAGEFLOW_LOG_LEVEL` | Host log level: `debug` \| `info` \| `warn` \| `error` (default `info`) |
| `STAGEFLOW_LOG_MAX_LINE_BYTES` | Cap stdout log line size (default `8192`) |
| `STAGEFLOW_BUILD_SHA` | Build commit SHA surfaced on health / `--version --json` (default `unknown`) |
| `STAGEFLOW_SQLITE_SYNCHRONOUS` | SQLite `synchronous` pragma (default `FULL`) |
| `STAGEFLOW_ALLOW_NETWORK_STORE` | Escape hatch to boot on NFS/CIFS (unsupported) |
| `STAGEFLOW_NO_AUTOSTART` | Disable detached Host autostart (container-safe); mutating CLI verbs fail with `autostart_disabled` |
| `STAGEFLOW_AUTO_RESUME_INTERRUPTED` | Opt-in boot auto-resume of `interrupted` stages (default off) |
| `STAGEFLOW_MAX_AUTO_RESUMES` | Cap on automatic resumes per attempt (default `3`) |
| `STAGEFLOW_TRIGGER_TICK_INTERVAL_MS` | `schedule`-kind trigger poll interval (default `30000`); `0` disables the schedule adapter — see [YAML catalog — Triggers](yaml-catalog.md#triggers-trigger-yaml) |
| `STAGEFLOW_GITHUB_POLL_INTERVAL_MS` | GitHub `event`-kind trigger poll interval (default `60000`); `0` disables the GitHub poll adapter — see [YAML catalog — Triggers](yaml-catalog.md#triggers-trigger-yaml) |

Full CI-related flags and env vars: [CI / headless](ci.md).

## See also

- [Quick start](quickstart.md) — first run walkthrough
- [Docker and self-hosting](docker.md) — backup/restore, volumes, provenance
- [CI / headless](ci.md) — GitHub Actions and `--json`
- [Providers](providers.md) — `sf_owned` credential storage
- [HITL](hitl.md) — `--skip-gates`, exit `2`, and `sf runs` answer/wait
- [MCP](mcp.md#tools) — `start_run` with `stage`, the tool `sf run-stage` talks to
- [A2A](a2a.md) — publish pipelines for other agents to call over JSON-RPC, plus `start_run` with `stage` when that caller has `allow_run_stage` (off by default)
