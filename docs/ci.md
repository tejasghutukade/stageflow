---
layout: default
title: Ci
---

# CI / headless

Stageflow is designed to run the same YAML catalog locally, in the operator console, and in CI. The **guest actor in CI is the CLI** — `sf ui` and MCP are not required in the job.

When a job calls `/api/*` or `/mcp` (for example a custom harness instead of `sf agents`), export the drive token from the Host data directory the job uses — the same file `sf ui` writes:

```bash
export STAGEFLOW_CONTROL_TOKEN="$(tr -d '\n' < "${STAGEFLOW_HOME:-$HOME/.stageflow}/control-token")"
```

Do not omit `Authorization` unless the Host was started with `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` (the shipped compose file sets it, with the port published on `127.0.0.1` only; set `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` to turn the token on). See [MCP — access control](mcp.md#access-control).

Run validate and pipeline commands from the **repository root** (`$GITHUB_WORKSPACE`) with path arguments:

```bash
sf validate --strict --json
sf run --task examples/hello-world/my-task.task.yaml --pipeline examples/hello-world/hello.pipeline.yaml --json
```

## Validate in CI

Check catalog shape before running agents:

```bash
sf validate --strict --json
```

| Exit | Meaning |
|------|---------|
| `0` | No errors |
| `1` | Validation errors (warnings alone pass unless `--strict` promotes manifest warnings) |

With no flags, `sf validate` validates **all pipelines and tasks** declared in `stageflow.yaml` (manifest-all), including each pipeline’s stages. `--pipeline` validates that pipeline and its stages (`uses:` / `include:`), not all tasks. `--task` validates that task file. The CLI rejects both `--pipeline` and `--task`. `--strict` promotes `catalog.manifest_missing` and `catalog.empty_catalog` warnings to errors. `--strict` does not promote `catalog.legacy_yaml` (only relevant if you still have pre-`io` catalogs), `pipeline.model_applies`, or `pipeline.route_all_gated`. `catalog.legacy_yaml` names replacement fields (for example `payload_schema` → `io.output.schema`). Convert older **contract** keys with `sf migrate-yaml` (dry-run default; `--write` to apply). That command does not rewrite `needs` / `fork` / `feedback_loop` — see [Upgrading older catalogs](yaml-catalog.md#upgrading-older-catalogs). Finding codes are additive.

Does not prove provider auth or checkout paths.

JSON output includes `ok`, `scope`, `checks`, `summary`, and `findings[]` with `severity`, `code`, `file`, `message`, `category`. The CLI remaps each finding’s `path` to `file`; MCP `validate` keeps `path`.

## Run in CI

```bash
sf providers login anthropic --type api_key --api-key-env ANTHROPIC_API_KEY
sf run --task examples/hello-world/my-task.task.yaml --pipeline examples/hello-world/hello.pipeline.yaml --json
```

Provider login writes the operator auth file (prefer `--api-key-env` over prompts). A job-local data directory is its own operator when `STAGEFLOW_CREDENTIAL_HOME` is set to that directory. The release and publish workflows set both `STAGEFLOW_HOME` and `STAGEFLOW_CREDENTIAL_HOME` to the workspace `.stageflow` directory. When an existing login lives under a non-default data directory, set `STAGEFLOW_CREDENTIAL_HOME` to that directory.

### Exit codes

| Code | `outcome` | When |
|------|-----------|------|
| `0` | `succeeded` | Pipeline completed |
| `1` | `failed`, `cancelled`, or `busy` | Stage error, validation at start, operator/API cancel, concurrency or queue conflict |
| `2` | `waiting` | Stage blocked on HITL |

A listed successor skipped by Route `if` (or skip-cascade from a skipped parent) is `skipped`, not `failed`; a run where all non-failed stages are `succeeded` or `skipped` exits `0`. A failed parent still fails the run: a [generic fan-in](yaml-catalog.md#generic-fan-in) Join stays pending even if that parent's `on` lists `failed`. Skipped siblings do not block a Join that has a succeeded parent.

For unattended CI, either use pipelines **without** `ask_operator`, or pass **`--skip-gates`** (fails the stage with exit `1` instead of parking). See [HITL](hitl.md). The CI guest uses `sf run --json` / `--skip-gates` only — it does not wait or answer with `sf runs`. Outside CI, humans and agents can continue a parked run with [`sf runs`](cli-reference.md#sf-runs).

Blocking `sf run` treats `cancelled` as terminal (exit `1`) the same way as `failed` — a cancel during the poll returns promptly instead of hanging.

### JSON stdout

One document per invocation with `--json`:

**Success:**

```json
{
  "ok": true,
  "outcome": "succeeded",
  "runId": "…",
  "runDir": ".stageflow/runs/…"
}
```

When start-run pairing produces warnings (for example `pipeline.model_applies`), the same document includes optional `findings[]` (`severity`, `code`, `file`, `message`, `category` — `path` remapped to `file`, matching `sf validate --json`). Warnings do not fail the run (`ok` / `outcome` / exit stay as today). Omitted `task.input` is treated as `{}` against each entry `io.input.schema`; a mismatch fails start-run as validate-shaped JSON (`task.invalid_shape`).

When concurrency slots are full but the admission queue still has room, start succeeds and the Host may admit the run as `queued`. Blocking `sf run` prints `queued at position N` on stderr, then waits until the run leaves the queue and reaches a terminal outcome. MCP `start_run` returns `{ "runId", "queued": true, "queuePosition" }` for that case — still a success, just slower to start.

**Waiting:**

```json
{
  "ok": false,
  "outcome": "waiting",
  "runId": "…",
  "runDir": "…"
}
```

**Failed (run created):**

```json
{
  "ok": false,
  "outcome": "failed",
  "runId": "…",
  "runDir": "…",
  "reason": "…"
}
```

**Cancelled** (run created, then cancelled — exit `1`):

```json
{
  "ok": false,
  "outcome": "cancelled",
  "runId": "…",
  "runDir": "…",
  "reason": "…"
}
```

`reason` is the cancel text stored as `cancel_reason` when present. Cancel signals live stage workers via process-group kill (SIGTERM, then SIGKILL escalation) so agent grandchildren are included in the tree.

**Busy** (`outcome: "busy"`, no `runId`):

```json
{
  "ok": false,
  "outcome": "busy",
  "code": "busy_capacity",
  "reason": "…",
  "activeCount": 3,
  "maxConcurrent": 3,
  "activeRunIds": ["…"]
}
```

`code` is `busy_capacity`, `busy_checkout`, or `busy_caller_quota`. **`busy_capacity` means the admission queue is full** (or concurrency is full when queuing cannot accept the run) — not merely “active slots are full,” which now queues instead. Capacity fields include `activeCount` / `maxConcurrent` / `activeRunIds`; checkout conflict includes `conflictingRunId` / `conflictingCheckout`. `busy_checkout` never queues. `busy_caller_quota` is for named-caller concurrency limits (queues while the global queue has room; rejects when that queue is full) — distinct from per-project `busy_capacity` rejects.

**Insufficient disk** (`outcome: "failed"`, no `runId`, exit `1`):

```json
{
  "ok": false,
  "outcome": "failed",
  "code": "insufficient_disk",
  "reason": "…",
  "freeBytes": 12000000,
  "minFreeBytes": 50000000
}
```

Distinct from `busy_capacity`. The run is not queued. The same floor is re-checked when a queued run would dequeue; a dequeue-time miss cancels that queued row with `cancel_reason: "insufficient_disk"`.

**Start failed without a run** (`outcome: "failed"`, no `runId`):

```json
{
  "ok": false,
  "outcome": "failed",
  "reason": "…"
}
```

Optional `code` when the start failure reports one.

A stage that uses a host-login MCP server (a console URL server that [signs in](mcp-servers.md#which-servers-the-host-calls)) is checked from the stored sign-in before a run is created. `sf run --json` then fails with no `runId` and `code` set to that result. `needs_auth`, `insufficient_scope`, and `connect_failed` stay distinct: signed out or expired is `needs_auth`, a store that cannot be read is `connect_failed`, and a later `403` with `insufficient_scope` is not rewritten. The document does not contain the access token, refresh token, or authorization code. Preflight does not refresh and sends no token. For a console URL server with no `Authorization` header and no stored sign-in it sends one unauthenticated request, to learn whether the server signs in. After the operator signs in, retry can use the server.

When the run was created and a stage then fails with one of those codes, or with `oauth_backend_unsupported` (the Claude backend cannot use a host-login server), the completion document sets both `reason` and `code` to that same string. They are not collapsed into one another.

**Validation failure during `sf run --json`:** stdout is **validate-shaped** JSON (`ok`, `scope`, `checks`, `findings`…) with **no** `outcome` / `runId`. Exit `1`. Distinct from `outcome: "failed"`.

`ok` is `true` only for `succeeded`.

### Including stage projections {#including-stage-projections}

Pass **`--include stages`** with **`--json`** to append a `stages[]` array to the completion document. Each item is a `StageProjection` (snake_case): `stage_id`, `status`, `envelope`, `artifacts`, and optional `last_at`, `pending_prompt`. A stage that published artifacts during the run also has `published_artifacts`: `{ key, version, kind, title }[]`. Each entry is a version that stage published in that run, including an unchanged republish. `version` is that publish, so a later run creating a newer version does not drop or rewrite this run's list. The field is omitted when that list is empty, so stages that did not opt in keep the previous shape. Exit codes are unchanged. (A different-home Host warning from `sf run` goes to stderr only and never changes stdout or the exit code; see [CLI reference](cli-reference.md).) `sf runs show --json` adds the same field on each stage. That `--include stages` schema is otherwise unchanged for diamond runs — it does not add `pipeline_track` or join-input fields. The multi-edge graph (a diamond join has two inbound `pipeline_track` edges; `blocked_by` lists unresolved parents) is on `sf runs show --json`, MCP `get_run`, and `sf export-run`. `--include stages` without `--json` exits `1`.

```bash
sf run --task examples/hello-world/my-task.task.yaml \
  --pipeline examples/hello-world/hello.pipeline.yaml \
  --json --include stages > sf-run.json
```

On success the document adds `stages[]` alongside the usual root keys (`ok`, `outcome`, `runId`, `runDir`). Without `--include`, the baseline shape is unchanged — no `stages` key.

If the run store cannot be read after completion (for example, a locked database), the command exits non-zero and prints an error to stderr instead of emitting JSON without `stages[]`.

**Added key.** Every run projection gains `catalog_revision` (`sf runs show --json`, `sf export-run`, `sf export-all`, MCP `get_run`, `wait_run` and the run resource) and so does the HTTP run detail. The value is the `sha256:…` hash of the [catalog revision](catalog-revisions.md#how-runs-use-revisions) the run is pinned to, or `null` for pipelines outside the project folder, older inline runs, and runs started before revisions. No existing key changes.

Run records store optional **`pipeline_path`** and **`task_path`** catalog locators (for resume and triage). These appear on MCP `get_run` and console run detail — not in CLI `--json` stdout.

### Handoff envelope extraction {#handoff-envelope-extraction}

After `sf run --json`, read stage deliverables without querying SQLite:

```bash
sf envelope get --from sf-run.json --stage author-diagrams \
  --detect-stage detect-changes --format handoff --json > envelope.json
```

| `--format` | Output |
|------------|--------|
| `envelope` (default) | Raw stage envelope JSON |
| `handoff` | CI deliverables shape: `{ skipped: true }` when detect emits `fork_choice: []`, otherwise `{ skipped: false, runId, runDir, stageId, diagrams: [{ diagram_type, spec_path, summary }] }` with absolute `spec_path` values |

Use `--from sf-run.json` to read `runId` and `runDir` from a prior `sf run --json` output file. `--detect-stage` is optional; when set, an empty `fork_choice` on that stage emits `{ skipped: true }` and exits `0`.

### Composite action

This repo ships [`.github/actions/sf-run`](../.github/actions/sf-run) for **same-repo** workflows only. It invokes `node dist/cli.js` (the **repo must be built** with `npm run build`), not the global `sf` from `npm i -g stageflow` used in the [recipe below](#github-actions-recipe). It runs `sf run --json --include stages`, optionally extracts a handoff envelope, and optionally writes `run-export.json`.

The action propagates any non-zero exit from `sf run`, including exit `2` (HITL waiting fails the GHA step). For unattended HITL pipelines pass `extra-args: --skip-gates`.

```yaml
- id: sf-run
  uses: ./.github/actions/sf-run
  with:
    pipeline: examples/archify-on-pr/archify-on-pr.pipeline.yaml
    task: examples/archify-on-pr/archify-on-pr.task.yaml
    checkout: ${{ github.workspace }}
    extra-args: --skip-gates --git-sha ${{ github.sha }}
    detect-stage: detect-changes
    stage: author-diagrams
```

| Input | Description |
|-------|-------------|
| `pipeline`, `task` | Required pipeline and task YAML paths |
| `checkout` | Checkout path for `sf run` (default: `${{ github.workspace }}`) |
| `extra-args` | Additional `sf run` flags |
| `detect-stage` | Stage id for fork skip detection in handoff extraction |
| `stage` | Stage id for handoff extraction (writes `envelope.json`) |
| `export-run` | Set to `true` to write `run-export.json` via `sf export-run` |

| Output | Description |
|--------|-------------|
| `run-id`, `run-dir` | From `sf-run.json` |
| `skipped` | `"true"` when handoff JSON has `skipped: true` |
| `envelope-path` | Path to `envelope.json` when `stage` is set |
| `run-export-path` | Path to `run-export.json` when `export-run` is `true` |

## CI identity metadata

Optional flags on `sf run` (auto-detected on GitHub Actions when omitted):

| Flag / env | Description |
|------------|-------------|
| `--git-sha` / `GITHUB_SHA` | Git commit |
| `--ci-pr-url` | Pull request URL (derived from `GITHUB_REF` when possible) |
| `--ci-job-url` | Job URL (derived from `GITHUB_SERVER_URL`, `GITHUB_RUN_ID`, etc.) |

Recorded on the run for operator triage in the console.

## Skills in CI {#skills-in-ci}

Stages can reference installed skills via the `skill:` field in stage YAML. Skills resolve from the **operator checkout** `{ cwd, agentDir }`, which the shared global Stageflow service fixes once, at daemon start — `sf run --operator-cwd`/`--operator-agent-dir` are accepted for compatibility but are now no-ops (see [CLI reference](cli-reference.md#sf-run)):

- **Project skills:** commit under `.pi/skills/<name>/SKILL.md` in the project git root. Set `STAGEFLOW_OPERATOR_CWD` before the service's first `sf run`/`sf ui`/`sf mcp` invocation in the job (or run from the repo root, which is the default `cwd` the service captures at start).
- **User/runner skills:** install under the Pi agent directory (`~/.pi/agent/skills/<name>/SKILL.md`), or set `STAGEFLOW_OPERATOR_AGENT_DIR` before the service starts to point at a Pi agent dir that contains a `skills/` subtree.

The service defaults to `{ cwd: process.cwd(), agentDir: getAgentDir() }` captured at the moment it auto-starts. Export the env vars in the job **before** the first command that could start the global service, when the job checkout is not the skill tree root or when skills live in a shared agent dir on the runner.

## Channels in CI

Stages that declare [`channels:`](yaml-catalog.md#stage-channels) work in CI. Put a `connections.yaml` in the workspace and supply every `env:NAME` secret it references as an environment variable (or `NAME_FILE`) on the Host; secrets are never written to run state or logs. Run start checks each connection live and fails with `channel_check_failed` when one does not work (bad token, missing secret, unreachable provider), with the provider-neutral `channelCode` in the preflight output. Run `sf doctor --pipeline <file>` as an earlier CI step to see the same result without starting a run. See [Communication channels](channels.md).

## Evals in CI {#evals-in-ci}

`sf eval run` works in a CI job the same way `sf run` does: it needs a Host (auto-started), the pinned eval engine (`sf eval engine install`, Node 22.22.0 or newer, about 1.2 GB; cache `$STAGEFLOW_HOME/eval-engine/`) and a provider login. It **calls models and costs money**, bounded by the eval's `max_cost_usd` (override with `--max-cost`), so run it on a schedule you choose or on changes to a stage, not on every push. Nothing in Stageflow starts evals for you in CI.

```bash
sf validate --strict --json            # includes eval files and datasets
sf eval engine install                  # once per runner (cache $STAGEFLOW_HOME/eval-engine)
sf eval run review-findings --repeats 3 --max-cost 2 --json
```

| Code | `outcome` | When |
|------|-----------|------|
| `0` | `passed` | The run completed and its pass rate is at or above the threshold |
| `1` | `below_threshold` | The run completed with a pass rate under the threshold |
| `1` | `failed` | The run could not finish, or the eval is invalid, the engine is missing, or the Host refused the start |
| `1` | `cancelled` | The run was cancelled (including Ctrl+C or SIGINT in the job) |
| `1` | `budget_stopped` | The run hit its cost limit; results are partial |

`sf eval run` never exits `2` (there is no waiting state). With `--json` stdout is one document:

```json
{
  "outcome": "below_threshold",
  "eval_run_id": "er_4f1c9a02b7d3",
  "eval_id": "review-findings",
  "pass_rate": 0.75,
  "pass_rate_ci": { "low": 0.52, "high": 0.98 },
  "threshold": 0.8,
  "results": { "executed": 72, "passed": 54, "errored": 0 },
  "reliability": 0.625,
  "cost_total": 1.2312,
  "fingerprint": "9b41c0aa",
  "url": "http://127.0.0.1:3847/#/evals/review-findings/runs/3"
}
```

`pass_rate`, `pass_rate_ci`, `threshold` and `reliability` are `null` when they cannot be computed. Errors (a missing eval, `EVAL_ENGINE_UNAVAILABLE`, `EVAL_RUN_ACTIVE`, an invalid eval) are `{ "error", "code"?, "status"? }` with exit `1`; an invalid eval prints the validation result instead. `sf eval validate --json` exits `0` or `1` like `sf validate`. To start a run and read it later, use `--no-wait` (prints `{ "eval_run_id", "status" }`) and then `sf eval runs show <evalRunId> --json`. Compare against an earlier run with `sf eval compare <a> <b> --json`. Details: [CLI reference: `sf eval`](cli-reference.md#sf-eval) and [Evals](evals.md).

### Agent evals in CI

An eval whose target is an agent runs the same way, with the same exit codes. The differences:

- **Cost.** A run pays for agent turns, a simulator model when a scenario is `simulated`, and the judge. A conversation of several turns costs several times a stage case, so keep `max_cost_usd` low (the default for agents is 1). A conversation that has started always finishes, so the spend can pass the limit by a little.
- **The agent must exist in the job's checkout.** The eval resolves `agents/<id>.agent.yaml` from the project, so run the job in a checkout that has the agent file. It does not need to be enabled (a warning, not an error).
- **Real tools need two consents.** An eval with `conversation.tools: real` also needs `conversation.allow_real_tools: true` in the file and `--allow-real-tools` on the command; without the flag `sf eval run` exits `1` with `EVAL_REAL_TOOLS_NOT_CONFIRMED` (`--json`: `{ "ok": false, "code": "EVAL_REAL_TOOLS_NOT_CONFIRMED", "message": … }`). Do not pass the flag in CI unless the job runs in a throwaway checkout. The default `read_only` stubs write, shell and unlisted tools.
- **Additive JSON.** The `--json` document gains `target_kind: "agent"`, `agent_id`, `agent_revision`, `mean_turns`, `mean_tool_calls` and `tools_policy`. Every key above is unchanged, and stage documents are byte-for-byte the same. Exit codes and `outcome` values are unchanged.

```json
{
  "outcome": "passed",
  "eval_run_id": "er_7a02c9d41b5e",
  "eval_id": "support-sample",
  "pass_rate": 0.92,
  "threshold": 0.8,
  "results": { "executed": 12, "passed": 11, "errored": 0 },
  "cost_total": 0.1184,
  "fingerprint": "c3d90b17",
  "target_kind": "agent",
  "agent_id": "support_sample",
  "agent_revision": 2,
  "mean_turns": 1.3,
  "mean_tool_calls": 0.2,
  "tools_policy": "read_only"
}
```

(Fields shown trimmed; the full document also has `pass_rate_ci`, `reliability` and `url`.) Conversations vary more than single outputs, so use `--repeats` of 3 or more and read `reliability` (pass^k) before trusting a green run. See [Evals: Evals for agents](evals.md#evals-for-agents).

### Sorting failures in CI {#sorting-failures-in-ci}

`sf eval sort <evalRunId>` and `sf eval suggestions <evalRunId>` read a finished run and need the same Host as other `sf eval` commands. Sorting is **manual only**: no run starts it, and it tags nothing. It sends each failed result to TypeSafe Jev (needs a key in `STAGEFLOW_PROVIDER_TYPESAFE_API_KEY`, `TYPESAFE_API_KEY` or `JEV_API_KEY`, or a stored `typesafe` provider login) or, with `--classifier judge`, to the run's judge model; it costs a little and is not part of the run's cost limit.

| Exit | Meaning |
|------|---------|
| `0` | Sorted (or listed); nothing failed to sort is still `0`, check `failed` in the JSON |
| `1` | Any error: unknown run, `EVAL_RUN_ACTIVE`, `EVAL_CLASSIFIER_UNAVAILABLE` (no key and no judge model), bad usage |

`sf eval sort --json` prints `{ batch_id, classifier, model, sorted, skipped, failed, triage_cost_usd, suggestions: [...] }`, where each suggestion has `case_id`, `repeat_index`, `bucket` (`agent_wrong`, `grader_wrong`, `case_wrong`, `unclear`), `failure_type`, `confidence`, `status`, `source` and `model`. `sf eval suggestions --json` prints `{ items, summary }` with counts by bucket and status and `low_confidence`. Errors are `{ "error", "code"?, "status"? }` with exit `1`, like `sf eval run`. See [Evals: Sort failures automatically](evals.md#sort-failures).

## Extensions in CI

Only provider-level hooks are supported today — for example `STAGEFLOW_CURSOR_EXTENSION` for Cursor-backed models. Per-stage extension YAML in the catalog is not supported in headless CI yet.

## GitHub Actions recipe

```yaml
name: Stageflow

on:
  pull_request:
  push:
    branches: [main]

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npm i -g stageflow
      - run: sf validate --strict --json

  run-pipeline:
    runs-on: ubuntu-latest
    needs: validate
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npm i -g stageflow
      - name: Provider auth
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: sf providers login anthropic --type api_key --api-key-env ANTHROPIC_API_KEY
      - name: Run pipeline
        env:
          # When skills live outside the repo checkout, set this so it's in
          # place before this step's `sf run` auto-starts the shared service
          # (STAGEFLOW_OPERATOR_CWD is captured once, at daemon start — the
          # --operator-cwd flag on `sf run` itself is a no-op, see
          # docs/cli-reference.md#sf-run):
          STAGEFLOW_OPERATOR_CWD: ${{ github.workspace }}
        run: sf run --task examples/hello-world/my-task.task.yaml --pipeline examples/hello-world/hello.pipeline.yaml --json --skip-gates
```

Adjust task, pipeline, and secrets for your project. Dogfood release automation lives in [`examples/github-release/`](../examples/github-release/). To rewrite notes on an already-published GitHub Release, run **Repair GitHub Release notes** from the Actions tab.

## Concurrency env vars

| Variable | Effect |
|----------|--------|
| `STAGEFLOW_MAX_CONCURRENT_RUNS` | Soft cap on parallel **active** runs; when full, new starts enter the admission queue instead of failing immediately |
| `STAGEFLOW_MAX_QUEUED` | Cap on persisted `queued` runs (default `32`). When this queue is also full, start returns `busy_capacity` |
| `STAGEFLOW_MIN_FREE_DISK_BYTES` | Optional free-space floor for start and dequeue (integer bytes or `N%` of the durable-root filesystem). Unset → admission check **off**. Below the floor when set → `insufficient_disk` (not queued) |
| `STAGEFLOW_DISK_WARN_BYTES` | Boot warn threshold for free space (bytes or `N%`); one-shot log at Host start, not an admission gate |
| `STAGEFLOW_GC_INTERVAL_MS` | Periodic retention sweep interval (default 1h); `0` disables. First sweep fires one interval after boot |
| `STAGEFLOW_SLIM_ARTIFACT_MAX_BYTES` | Artifact size above which SLIM may reclaim (default 1 MiB) |
| `STAGEFLOW_BARE_CACHE_TTL_MS` | Bare clone cache TTL before eviction eligibility (default 30d) |
| `STAGEFLOW_SLIM_SUCCEEDED_MS` | SLIM window for `succeeded` runs (default 3d) |
| `STAGEFLOW_PURGE_SUCCEEDED_MS` | PURGE window for `succeeded` runs (default 30d) |
| `STAGEFLOW_SLIM_FAILED_MS` | SLIM window for `failed` runs (default 30d) |
| `STAGEFLOW_PURGE_FAILED_MS` | PURGE window for `failed` runs (default 90d) |
| `STAGEFLOW_SLIM_CANCELLED_MS` | SLIM window for `cancelled` runs (default 30d) |
| `STAGEFLOW_PURGE_CANCELLED_MS` | PURGE window for `cancelled` runs (default 90d) |
| `STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN` | Parallel stages within one run |
| `STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES` | Stage worker process cap |
| `STAGEFLOW_OPERATOR_CWD` | Operator checkout root for skill resolution (see [Skills in CI](#skills-in-ci)) |
| `STAGEFLOW_OPERATOR_AGENT_DIR` | Pi agent directory for user/runner skills |

## `sf update --check`

| Code | When |
|------|------|
| `0` | Up to date |
| `1` | Check error (`lastCheckError` set) |
| `10` | Newer stable version available |
| `11` | Checks disabled (env, setting, CI, managed console, or source checkout) |

With `--json`, stdout is one `UpdateStatus` object (same fields as `GET /api/update`).

| `lastCheckError` | When |
|------------------|------|
| `update_check_failed` | Packument parse error or no `latest` dist-tag |
| `update_registry_timeout` | Registry or GitHub request timed out (5 s) |
| `update_registry_error` | Registry HTTP error or network failure |
| `update_check_rate_limited` | `POST /api/update/check` more than once per minute (`429`) |

## `sf update` apply and rollback

`sf update [--yes] [--json]` applies the latest stable release. `sf update --rollback [--yes] [--json]` restores the newest update backup and reinstalls its previous version. `--check` codes above are unchanged. `--json` prints one object on stdout (fields in [the CLI reference](cli-reference.md#sf-update)); progress is on stderr.

| Code | Apply | Rollback |
|------|-------|----------|
| `0` | Installed and verified (`succeeded`), or already up to date | Previous version reinstalled and the backup restored |
| `1` | Refused or failed before a terminal outcome: non-TTY without `--yes`, confirmation declined, preflight blockers, Host rejected the apply, check error | Refused: Host still running, no update backup, non-TTY without `--yes`, confirmation declined, or an update already in progress |
| `11` | Checks are disabled, so there is no target version | — |
| `12` | Install cannot update itself. The pinned command is printed. Nothing is changed | In-place rollback is not available for this install. Nothing is changed |
| `13` | Apply failed and the updater rolled back (`rolled_back`) | — |
| `14` | Rollback did not finish (`failed_manual`) | Rollback did not finish (`failed_manual`) |
| `15` | Apply cancelled during drain | — |
| `16` | Apply `failed` or `interrupted` | Rollback failed before `rolled_back` |

A Host-down apply that succeeds does not start the Host. The text output includes `sf ui` and `sf mcp`. JSON includes `hostStart: "sf ui"`.

### `GET /api/update/preflight` (operator, drive token)

Query `version` must equal the cached `latest` from `GET /api/update` (after a successful check); otherwise the Host responds `409` with `update_version_mismatch`.

Preflight returns `200` with `version`, `ok`, `blockers`, `warnings`, and `backup` (`estimatedBytes`, `freeBytes`, `requiredBytes`). It changes no state.

| Code | Role |
|------|------|
| `update_version_mismatch` | Query `version` ≠ cached `latest` (HTTP `409`) |
| `update_active_stages` | Blocker — stage worker processes still running |
| `update_eval_running` | Blocker — eval run in progress |
| `update_agent_turns` | Blocker — streaming agent turn |
| `update_author_turns` | Blocker — Workshop, agent-author, or Guide author turn |
| `update_other_processes` | Blocker — another process using the same package install |
| `update_in_progress` | Blocker — `update.lock` is held |
| `update_disk_low` | Blocker — free space under 2× migrated database size plus package allowance |
| `node_engine_unsupported` | Blocker — running Node does not satisfy target `engines.node` |
| `update_not_allowed` | Blocker — install capability is not `auto` |
| `update_hitl_gates_waiting` | Warning — runs parked at HITL gates (resume after restart) |
| `update_triggers_due_soon` | Warning — schedule trigger due within 15 minutes |
| `update_inbound_active` | Warning — enabled public web chat or inbound agent channel |
| `update_process_list_unreadable` | Warning — could not read the process list (darwin/linux best effort) |

### Update API (operator, drive token)

| Code | When |
|------|------|
| `update_unavailable` | Update service not wired on this Host (`503`) |
| `update_check_setting_invalid` | Body to enable/disable checks is not a boolean (`400`) |
| `update_nothing_to_skip` | Skip requested but there is no `latest` cached |

### `POST /api/update/apply` and `POST /api/update/cancel` (operator, drive token)

Body is `{ "version", "confirm" }`. Both must equal the cached `latest`. A read token or any non-drive caller gets `403` `update_not_allowed`.

| Code | When |
|------|------|
| `update_version_mismatch` | Missing fields (`400`) or `version` / `confirm` is not the cached `latest` (`409`) |
| `update_not_allowed` | Caller is not a full-control operator, or the install capability is not `auto` (`403`) |
| `update_preflight_failed` | Preflight blockers other than active stages (`412`, body includes `blockers`) |
| `update_in_progress` | An apply lock is already held (`409`) |
| `host_updating` | New runs, trigger fires, agent turns, and eval runs while the Host is draining (`503`) |
| `update_drain_timeout` | The drain deadline elapsed. The apply is `cancelled` and the Host accepts work again |

`202` returns the apply state (`preparing`, `draining`, `backing_up`, or `handing_off`). Cancel is accepted only while `draining`. The drain deadline is `STAGEFLOW_UPDATE_DRAIN_MS` (default 30 minutes). The drain waits for active stages to finish; it does not signal them.

### Updater and journal outcome codes

Recorded on `lastOutcome.code` (console, `GET /api/update`, `sf doctor`, `sf update --json`):

| Code | When |
|------|------|
| `update_backup_failed` | The pre-update backup could not be written (other than low disk); nothing was installed and the Host resumed work |
| `update_install_failed` | `npm install -g` failed or timed out |
| `update_verify_failed` | Installed `--version` or native-module check failed |
| `update_start_failed` | New Host exited during health check (config, `STORE_NEWER`, crash, …) |
| `update_health_timeout` | New Host did not become ready within the health deadline |
| `update_rollback_failed` | Automatic rollback did not finish (`failed_manual`; see recovery text) |
| `update_interrupted` | Updater process gone while journal was non-terminal (power loss, kill, crash) |
| `update_disk_low` | Backup step could not fit on disk |

### CLI-only refusal codes

| Code | When |
|------|------|
| `update_no_backup` | `sf update --rollback` with no qualifying backup on disk |

## Host lifecycle (sf ui / sf mcp)

`sf run`'s exit codes `0` / `1` / `2` above are unchanged. The long-lived Host (`sf ui` / `sf mcp`) uses a separate exit table.

### Host exit codes

| Code | Meaning |
|------|---------|
| `0` | Clean shutdown. Signal received, drain completed within the grace period, stages finished or recorded `interrupted`, SQLite checkpointed and closed |
| `1` | Unhandled crash; state may not be checkpointed |
| `2` | Reserved — never used by the Host (`sf run` uses `2` for waiting) |
| `3` | Refused to start: invalid configuration (bad bind, malformed env, unwritable `$STAGEFLOW_HOME`) |
| `4` | Refused to start: on-disk store schema is newer than this binary |
| `5` | Forced shutdown. Grace period expired; workers were SIGKILLed. `interrupted` records were attempted and may be incomplete |
| `6` | Escalated shutdown. A second SIGTERM/SIGINT arrived during the drain |

### Host shutdown and lock

Each shutdown phase (stop accepting work, drain stages, close the store, close connections) is logged as `host.shutdown.phase`. A telemetry flush or MCP close that has not finished by the grace deadline (or a second signal) is logged as `host.shutdown.phase_timeout` and shutdown goes on to close the store. MCP and A2A waits in flight abort at shutdown and return `503` with `host_shutting_down`. A second Host on the same data directory refuses to start with the error code `host_locked`; the CLI prints `host_locked: <message>` on stderr and exits `1`. See [Data directory](data-directory.md) for the heartbeat rules.

### Host env vars

| Variable | Effect |
|----------|--------|
| `STAGEFLOW_SHUTDOWN_GRACE_MS` | SIGTERM/SIGINT drain budget in ms (default `8000`). Workers get grace − 2000 ms; the final 2 s are reserved for `interrupted` writes and WAL close. Pair with compose `stop_grace_period` — raising grace without raising `stop_grace_period` truncates the drain under `docker stop`'s default 10 s window |
| `STAGEFLOW_UPDATE_DRAIN_MS` | How long `POST /api/update/apply` waits for active stages to finish before cancelling (default 30 minutes). The update drain does not SIGTERM or SIGKILL stage workers |
| `STAGEFLOW_LOG_FORMAT` | `json` or `pretty`. Default: `pretty` on a TTY, `json` otherwise (container / piped logs) |
| `STAGEFLOW_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` (default `info`) |
| `STAGEFLOW_NO_AUTOSTART` | When set (truthy, not `0`/`false`), CLI verbs that would spawn a detached Host refuse with `autostart_disabled` instead — required for container images where the entrypoint already runs the Host |
| `STAGEFLOW_AUTO_RESUME_INTERRUPTED` | Opt-in boot auto-resume of `interrupted` stages (default off). Reconciliation still writes `interrupted` unconditionally |
| `STAGEFLOW_MAX_AUTO_RESUMES` | Cap on automatic resumes per stage attempt (default `3`). Past the cap the stage stays `interrupted` with reason `auto_resume_capped`; explicit `stage_action` with `action: resume` / `sf runs resume` still works and resets the counter |

## State in CI

Runs write under the **global durable root** (`$STAGEFLOW_HOME`, default `~/.stageflow/` on the runner). Set `STAGEFLOW_HOME` to a job-local path and cache or artifact that directory if you need post-job inspection; ephemeral runners can discard it. That directory is the operator store when `STAGEFLOW_CREDENTIAL_HOME` is set to the same path. The release and publish workflows set both. See [Data directory](data-directory.md).

## PR diagrams (Archify) {#pr-diagrams-archify}

This repo dogfoods [`examples/archify-on-pr/`](../examples/archify-on-pr/) in
[`.github/workflows/archify-pr-diagrams.yml`](../.github/workflows/archify-pr-diagrams.yml).

The workflow is **manually triggered** via `workflow_dispatch` (not automatic on
every PR). Inputs: `pr_number` and/or `head_ref` (provide one), plus optional
`base_ref` (default `main`). Sticky PR comments run only when `pr_number` is set.

Provider auth uses **OpenRouter** (`OPENROUTER_API_KEY`), not OpenAI.
`scripts/prepare-ci-context.sh` writes full `changed_files`, filtered
`relevant_files`, and deterministic `diagram_types` / `change_summary` /
`expected_fork_choice` from path rules; when the relevant set is empty, GHA
skips the pipeline early. **detect-changes** copies that context into
`changes.json` and the envelope (no type-selection heuristics) and sets
`author_diagrams` true iff `diagram_types` is non-empty. Pipeline
completion checks the handoff against ci-context via
`scripts/validate-detect-envelope.mjs`. Route `if` on `author_diagrams`
skips **author-diagrams** when no types were selected; otherwise that
stage writes `{type}.spec.json` per type in one session. The workflow uses
[`.github/actions/sf-run`](../.github/actions/sf-run) with `export-run: true`,
then runs Archify `deliver` for each spec via `scripts/deliver-diagrams.sh`,
uploads per-type HTML (unzipped for in-browser viewing) plus a `diagrams/`
bundle, and updates a sticky PR comment when applicable. Skill provisioning uses
`sf skills install --from-zip`; agents do not install Archify or post comments.

When `relevant_files` is empty, GHA skips deliver, upload, and comment before
`sf run`. Fork PRs cannot receive bot comments with the default token; see the
example README.

## See also

- [CLI reference](cli-reference.md) — full flag list
- [HITL](hitl.md) — exit `2` and `--skip-gates`
- [Providers](providers.md) — non-interactive login
- [MCP](mcp.md) — not required for CI
- [Evals](evals.md) — datasets, graders, cost limits and `sf eval run`
