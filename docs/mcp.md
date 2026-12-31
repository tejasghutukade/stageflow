---
layout: default
title: Mcp
---

# MCP

Stageflow serves **Streamable HTTP** MCP with **stateful sessions as the product default**. Host it via either:

- `sf ui` — operator console + MCP
- `sf mcp` — headless: same console REST API + MCP, minus the static console assets (no browser)

Default endpoint:

```
http://127.0.0.1:3847/mcp
```

The URL is printed on boot. Point Cursor or another MCP client at this URL while the host process is alive.

Stage agents consuming author-declared MCP is a different surface. Operator-host MCP can list catalog models and list or probe the project's `.mcp.json` servers and the servers saved from the console (Settings → Project MCP) the same way Settings and HTTP do; inspect is not attach. YAML `mcp:` still allowlists what a stage receives. See [YAML catalog — Stage MCP](yaml-catalog.md#stage-mcp). Adding servers and secrets from the console, OAuth sign-in and who may fill `${VAR}` are covered in [MCP servers](mcp-servers.md).

**Breaking (Slot 6):** stage `.mcp.json` `${VAR}` interpolation resolves against the curated stage environment only — not Host ambient env. Declare tokens in `secrets:` (often `as: env`) or use `${VAR:-default}`. A secret saved from the console can be declared in `secrets:` too; it then fills `${VAR}` in the stage's MCP servers only and is never placed in the stage environment. See [migration-stage-environment.md](migration-stage-environment.md).

## Sessions (how MCP works)

1. Client `POST /mcp` with an `initialize` request (no session header).
2. Server responds with an `Mcp-Session-Id` header.
3. Client opens `GET /mcp` with that header for the SSE listen channel (server→client notifications).
4. Subsequent tool / resource calls reuse the same session header on `POST /mcp`.
5. `DELETE /mcp` with the session header closes the session.

Sessions enable run **resource subscribe** and `notifications/resources/updated`. Without a GET listen stream, tools still work on the session; push updates will not be delivered.

`createHttpHost` applies a shared Host/Origin allow-list (see [Access control](#access-control)) on `/mcp` and every `/api/*` route. Absent `Origin` is allowed on ordinary routes; a present `Origin` must match the allow-list. Point clients at the advertised URL printed on boot (or the console Settings → MCP endpoint).

### Backup, export, and restore

Backup and whole-store restore stay on the HTTP API (`manage` scope). Per-run export is available over MCP and HTTP; whole-instance export remains HTTP-only:

- `POST /api/backup` / `GET /api/backup/<name>` — manage scope (archives may contain credentials)
- MCP `get_run` with `view: export` / `GET /api/runs/<id>/export` — read scope (single-run `projectRun` + `run_manifest`)
- `GET /api/runs/<id>/debug-bundle` — read scope (capped redacted post-mortem; CLI `sf debug-run`; no MCP tool)
- `GET /api/export` — read scope (NDJSON whole-instance export)
- `POST /api/restore` — manage scope; stages a restore and drains the Host

See [Docker and self-hosting](docker.md) and [CLI reference](cli-reference.md).

### HTTP error codes

Error bodies are `{ "error": string, "code"?: string }`. These codes are stable:

| Status | `code` | When |
|--------|--------|------|
| 400 | `invalid_json` | Request body is not valid JSON |
| 400 | `invalid_body` | Body is `null`, a scalar or an array where an object is required |
| 400 | `invalid_path` | Malformed percent-encoding in a path segment |
| 400 | `invalid_id` | Workshop build or session id that is empty or contains `/`, `\` or `..` |
| 400 | `invalid_settings` | `POST /api/settings` `maxConcurrent` is not an integer from 1 to 64 |
| 413 | `payload_too_large` | Body over 16 MiB (some routes enforce a lower cap) |
| 404 | `not_found` | `GET /api/backup/<name>` or `GET /api/archive/<name>` names a file that does not exist, or the backups directory is missing |
| 404 | `restore_not_found` | `POST /api/restore` names a backup that does not exist |
| 400 | `restore_invalid_archive` | Restore archive is not a valid gzip or tar file; nothing is staged and the Host does not drain |
| 404 | `task_not_found` | `POST /api/runs` `task` path does not exist in any project the caller can see (the body never carries an absolute path) |
| 400 | `task_project_mismatch` | `POST /api/runs` `task` path, or MCP `start_run` `task_path`, is not in the pipeline's project but is in another one the caller can see. A run's task and pipeline come from one project; the message names both |
| 404 / 409 | `run_not_found`, `stage_not_found`, `stage_not_resumable`, `retry_in_progress`, `run_not_retryable`, `resume_session_missing` | Stage retry and resume refusals; HTTP status is unchanged |
| 404 / 409 | `not_found`, `conflict` | Retry or resume refusal that has no more precise code |
| 500 | `resume_failed` | A resumed timed-out stage ran and the resume did not complete |

After a successful `POST /api/restore` is applied at boot, the staged archive under `restore-pending/` is deleted; the restored data is in the store and `restore.applied` blocks re-applying it.

### Access control

| Env | Role |
|-----|------|
| `STAGEFLOW_ALLOWED_HOSTS` | Extra hostnames/IPs (optional `:port`). Unset → loopback only. Loopback always allowed. `*` rejected. |
| `STAGEFLOW_REQUIRE_CONTROL_TOKEN` | `1` turns on generation of `$STAGEFLOW_HOME/control-token`. Same switch as `require_control_token: true` in `$STAGEFLOW_HOME/config.yaml`. Off by default. |
| `STAGEFLOW_CONTROL_TOKEN` / `_FILE` | Bearer **manage** scope (implies drive and read). `caller_id` **`default`**. Setting one turns bearer auth on. Required when bind is non-loopback, unless generation is on or `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1`. With both set, generation wins. |
| `STAGEFLOW_CONTROL_TOKEN_<NAME>` / `_FILE` | Named **manage** token. `caller_id` is `<NAME>` lowercased. `NAME` must not be empty or `FILE` (so `_FILE` stays the default-token file pointer). |
| `STAGEFLOW_READ_TOKEN` / `_FILE` | Bearer **read** scope only (`caller_id` **`default`**). Singular — there is no `READ_TOKEN_<NAME>`. |

Send `Authorization: Bearer <token>` on protected requests. The Host digests the presented bearer once and compares it against **every** configured token digest (constant-time; no early-return oracle).

**Named tokens are attribution and quota only — not isolation.** Any valid drive token can still read or mutate any `run_id`. Do not treat `caller_id` as a tenancy boundary.

Optional host `config.yaml` quotas (after global capacity reserve; distinct from per-project reject):

```yaml
callers:
  ci_github:
    max_concurrent: 2
  default:
    max_concurrent: 1
```

When a caller is at its quota but the Host still has global slots, the start is **queued** and success may include `queuedCode: "busy_caller_quota"`. If the admission queue (`STAGEFLOW_MAX_QUEUED`) is also full, start fails with `code: "busy_caller_quota"` (≠ `busy_capacity`). Per-project caps still **reject** with `busy_capacity` + `scope: "project"` and never queue. Global queue-full remains `busy_capacity`.

CLI starts are unattributed (`surface: cli`, null `caller_id`). MCP/REST stamp `caller_id` from the authenticated bearer only — never from body, query, or tool args. `get_run` (omit `runId`) / `GET /api/runs?caller_id=` filter by stored attribution.

### Scopes {#scopes}

Since 0.73.76 a request has one of three scopes. Each includes the ones above it in this table.

| Scope | Allows |
|-------|--------|
| `read` | See everything the owner has |
| `drive` | Also create, edit and run, and answer gates |
| `manage` | Also connections, secrets, MCP servers, A2A callers, consumer identity and Host settings |

The control token and named tokens are `manage`; `STAGEFLOW_READ_TOKEN` is `read`. An embedded Host can name the person behind a request and narrow them further ([Who is asking](embedding-a-host.md#who-is-asking)). With no token configured, every request is `manage`.

| Surface | Scope |
|---------|-------|
| `GET`/`HEAD` `/api/*` | `read` |
| Mutating `/api/*` (`POST`/`PUT`/`PATCH`/`DELETE`) | `drive` |
| `/api/connections*`, `/api/email/accounts*`, `/api/mcp-secrets*`, `/api/backup*`, `/api/archive*`, `/api/update*`, `POST /api/restore`, provider login and logout, `/api/console-login/mint` (any method) | `manage` |
| Mutating `/api/project-mcp*`, `/api/a2a/*`, `/api/identity*`, `/api/browser/profiles*`, `/api/settings`, `/api/telemetry*` | `manage` |
| `/mcp` | A `manage` token, as before (the read token is refused). Each tool then needs its own scope |
| `GET /api/health` | `read` (a missing bearer is 401). Open probes: `/livez`, `/readyz`, `/api/auth-hint`, `/api/console-login` |
| A2A (`/a2a*`, agent card) | Own per-caller tokens |
| Static console files | Ungated |

Some requests need more than their route:

- setting a webhook trigger's secret needs `manage`;
- writing a project's `connections.yaml` or `a2a.yaml` through the catalog needs `manage`, and so does reading `connections.yaml`, through the catalog or a run's checkout (its diffs leave the file out);
- live view: watching is `read`; taking control, input and navigation are `drive`.

Over MCP, `tools/list` names only the tools the request may call. Calling another answers an error result `{ "error": "insufficient_scope", "code": "insufficient_scope", "required_scope": "drive", "status": 403 }`.

| Scope | Tools |
|-------|-------|
| `read` | `get_started`, `list_catalog`, `validate`, `read_pipeline`, `get_run`, `run_stats`, `get_stage`, `run_files`, `wait_run`, `list_waiting`, `get_trigger`, `get_agent`, `get_agent_session`, `get_memory`, `get_eval`, `get_eval_run`, `get_eval_results`, `compare_eval_runs`, `get_eval_failures`, `get_function`, `get_artifact` |
| `manage` | `get_connection`, `save_connection`, `test_connection`, `remove_connection`, `probe_project_mcp`, and `validate` with `kind: connection_recipient` |
| `drive` | Every other tool |

The Guide and project agents call these tools with the scope of the person who is talking to them. Scheduled turns, channel messages and public web chat have no person behind them and are not limited by one. What they may do is settled when the agent is written:

- creating, saving, enabling or restoring an agent that is granted a `manage` tool, or that delegates to such an agent, needs `manage`. That includes `probe_project_mcp`, which the `discover` group holds. Turning it off or archiving it needs `drive`;
- an agent with no such tool stays at `drive` for its Stageflow tool calls in turns no person started;
- publishing a channel to a revision of an agent that holds `manage` tools needs `manage`, over HTTP and MCP. `sf publish` writes the local data directory as its operating system user and has no scope;
- approving a paused `manage` tool needs `manage`, and so does approving `save_agent`, `set_agent_enabled`, `agent_chat` or `publish_channel` for an agent that holds `manage` tools. Denying needs `drive`.

A scope limits what a request asks the Host to do. It is not a sandbox: someone with `drive` can author and run stages and agents that execute shell commands as the Host's operating system user, and that shell can read the Host's files.

Missing/malformed credentials → `401` + `WWW-Authenticate: Bearer`. Valid token or actor, scope too low → `403` with `{ "error": "insufficient_scope", "code": "insufficient_scope", "required_scope": "<scope>" }` (`/api/update*` keeps `code: "update_not_allowed"`). Host/Origin failures → `403` before bearer checks. Audit records carry `actor_id` when an actor is known.

For curl, scripts, and MCP client `headers`, export the drive token from the Host's file (the CLI reads the same path when the env vars are unset):

```bash
export STAGEFLOW_CONTROL_TOKEN="$(tr -d '\n' < "${STAGEFLOW_HOME:-$HOME/.stageflow}/control-token")"
# or
export STAGEFLOW_CONTROL_TOKEN_FILE="${STAGEFLOW_HOME:-$HOME/.stageflow}/control-token"
```

Omit `Authorization` on `/api/*` and `/mcp` when the Host has no control token. That is the default on loopback: `sf ui` and `sf mcp` do not mint one. Turn generation on with `require_control_token: true` in `$STAGEFLOW_HOME/config.yaml` or `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1`, or set `STAGEFLOW_CONTROL_TOKEN` / `_FILE` yourself. `/livez` and `/readyz` stay open either way. `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` is what lets a non-loopback bind start with no token.

When control-token generation is on (`require_control_token: true` or `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1`) and `STAGEFLOW_CONTROL_TOKEN` and `_FILE` are unset, the Host reuses `$STAGEFLOW_HOME/control-token` when that file is a regular file owned by the current user, mode `0600`, and the token is valid. It mints a new token only when the file is missing or not reusable (for example mode `0644`, a symlink, or another owner), and it writes the file only after listen succeeds. `Control token: <token>` is printed when this process mints a token, including when stdout is not a terminal. A reused file prints `Control token file: <path>` only. The detached service child does not print the value. A second `sf ui` or `sf mcp` that finds this Host already answering the port exits 0 without replacing the file, and `sf ui` opens the console signed in. Another program, a Host using another data directory, or an older Stageflow Host on the port makes it exit 1 with a message that names which. When a token is configured, that bearer is required on `/api/*` and `/mcp`. `/livez` and `/readyz` stay open, as do `/api/auth-hint` (the token file path, loopback callers only; any caller learns when the token is not in a file: `source: "env"` for `STAGEFLOW_CONTROL_TOKEN`, `"operator"` for tokens passed to `createHost`) and `/api/console-login` (the one-time code exchange, loopback callers only). The CLI reads the file when generation is on and the env var is unset. A stage does not receive the control token. Its cache, temporary and working directories are inside the data directory (`~/.stageflow` by default, `/data` in Docker), and an unsandboxed stage runs as your user, so it can find and read the token file. Use the stage container sandbox (`STAGEFLOW_STAGE_CONTAINER_IMAGE`) when a stage runs untrusted code. Never put the token in stage `secrets:`. `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` is an explicit opt-in to start a non-loopback bind with no token. The shipped Compose file sets it and leaves generation off; it publishes the port on `127.0.0.1` only and the process inside binds `0.0.0.0`. `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` in the environment wins over the opt-in, so setting it in `.env` turns the token on, and the token file is `/data/control-token` inside the container. Leave the opt-in unset when the port is reachable beyond this machine. An `Origin`, when present, must match the `Host` header's host and port. Prefer `sf mcp` in containers with `STAGEFLOW_BIND=0.0.0.0` and `STAGEFLOW_ALLOWED_HOSTS` set to the public hostname. See [migration-stage-environment.md](migration-stage-environment.md).

### Stateless escape hatch (test/debug)

For clients or harnesses that must avoid session headers:

```bash
sf mcp --mcp-stateless
# or
STAGEFLOW_MCP_STATELESS=1 sf mcp
```

Same flag/env applies to `sf ui`. Stateless mode uses per-request create/teardown (`sessionIdGenerator: undefined`). Every tool call — including the long-poll `wait_run` — works in both session and stateless modes, since each is still a single request/response. Resource **subscribe/notify** requires session mode + GET SSE listen.

## Audit and who changed a run

Each call that changes a run writes one `audit` log record, over HTTP (the console and `sf runs` use it) and MCP: `caller_id`, `surface`, `action`, `target_run_id`, `target_stage_id` for stage actions, `outcome`, and `client` and `actor_id` when known. Actions: `answer_gate`, `decide_feedback_loop`, `retry_stage`, `resume_stage`, `recover_stage`, `stop_recovery`, `abandon_stage`, `cancel_run`, `delete_run`, `gc_runs`. An operation that was attempted and refused (for example a run in the wrong state) is recorded with `outcome: "error"`. A request turned away before that is not recorded: a missing or under-scoped token, another owner's run, and some input validation errors (a malformed body or missing field). A `gc_runs` record is written only when GC executes, not for a dry run, and names no run; the `run_retention_sweep` log line has the counts.

The run also keeps who did it, in the run store:

```json
{ "caller_id": "ops", "surface": "rest", "client": "console", "actor_id": "u-7", "actor_name": "Robin" }
```

`caller_id` is the control token's name, or null when no token is configured. `actor_id` and `actor_name` come from [`resolveOwner`](embedding-a-host.md#who-is-asking). `client` is what the caller said in `X-Stageflow-Client`; it is not verified.

- **Current engine:** `actor` is on the stage events for abandon (`failed`), cancel (`failed`, `skipped`), retry (`retry_requested`), resume (`resumed`), manual recovery and feedback-loop decisions. A gate answer is in the audit log only.
- **Next engine:** `actor` is on the run's operator events, gate answers included.

`get_run` reports `failed_by` (the actor, plus `at`) when an operator's action failed `failed_stage_id`.

## `sf mcp` vs `sf ui`

| Host | Serves | Browser |
|------|--------|---------|
| `sf ui` | Console REST/static + `/mcp` | Opens by default |
| `sf mcp` | Console REST (no static assets) + `/mcp` | No |

`sf mcp` mounts the **same** `createOperatorRoutes` surface as `sf ui` — every `/api/*` route is available on both; only the console's static files are omitted. Both hosts apply the [access control](#access-control) Host/Origin allow-list and bearer token to `/mcp` and `/api/*`. A Host start generates a control token only when generation is on and the operator did not set a token. Otherwise `/api/*` and `/mcp` do not require a bearer. `/livez` and `/readyz` stay open.

Both use the same **global durable-root** run store (`$STAGEFLOW_HOME`, default `~/.stageflow/`) and default port `3847` on the shared global service. Catalog membership is **seeded ∪ registered** roots under that store — not the shell cwd where you started the Host. Run **either** `sf ui` **or** `sf mcp` at a time. A second start on the same port finds the Host already up, prints that, and exits without replacing the control token. Different ports against the same store with two managers is unsupported. `sf run` / `sf run-stage` / mutating `sf runs` verbs also auto-start this service headlessly if nothing is listening yet. See [Data directory](data-directory.md) and [Catalog roots](#catalog-roots-and-project_root).

MCP tools browse pipelines/tasks under those catalog roots and persist runs in the global durable root — not the Host process boot cwd.

Implementation: `src/mcp/server.ts`, `src/mcp/tools.ts`, `src/mcp/resources.ts`, and domain `*Tools.ts` modules. Every Host tool registers through `withToolDefaults` (`defineTool.ts`): annotations come from `TOOL_META` risk; `tools/list` input schemas omit `$schema`; descriptions must not name REST routes (registration throws if a description contains `/api/`). Run polling, artifacts, checkout, and tail helpers live in `src/runread/` (also used by HTTP, CLI, A2A, and evals).

> **Breaking change (pipeline-owned catalog):** `list_catalog` with `kind: pipelines` returns manifest filesystem path listings (objects with `path`, `id`, …), not bare pipeline ids. `start_run` requires a `pipeline` path and exactly one of `task_path` or inline `task`. Update MCP clients that passed ids like `"hello"`.

## Resources

### `stageflow://runs/{runId}`

Runs-only resource template. Catalog discovery stays on `list_catalog` with `kind: pipelines` / `list_catalog` with `kind: tasks` tools — there is **no** `stageflow://catalog/pipelines` resource in v1.

| Operation | Notes |
|-----------|-------|
| `resources/list` | Enumerates known runs as `stageflow://runs/{runId}` |
| `resources/read` | JSON text of the lean `get_run` projection (no stage events) |
| `resources/subscribe` | Session mode + GET SSE; receive `notifications/resources/updated` |

**When `updated` fires:** run created; run `status` changes; waiting fields appear or clear (HITL park / resume). Not on every stage activity log line.

### Dual observation paths (permanent)

| Path | Mechanism |
|------|-----------|
| `wait_run` | Poll-inside-wait tool; works without sessions / without the change bus |
| Resource subscribe | Push via GET SSE; complementary, not a replacement for `wait_run` |

Compose either way:

```
start_run → wait_run (until waiting/any) → answer_gate → wait_run (until terminal)
```

```
start_run → wait_run (until waiting/any) → decide_feedback_loop → wait_run (until terminal)
```

```
start_run → resources/subscribe(stageflow://runs/{runId}) → on updated, get_run / answer_gate / decide_feedback_loop
```

## Catalog roots and `project_root` {#catalog-roots-and-project_root}

The Host is machine-global under `$STAGEFLOW_HOME`. Catalog roots are:

| Kind | Wire `project_root` | Notes |
|------|---------------------|-------|
| `registered` | Absolute filesystem path | Durable rows in the store projects registry (ensure / past-run backfill) |
| `workspace` | `workspace` | `$STAGEFLOW_HOME/workspace`, always present; on a new install it holds the [starter pipelines](quickstart.md#starter-pipelines) once a provider is connected |
| `seeded` | Symbolic id | Read-only catalogs a Host is configured with. The packaged Host has none |

There is **no** mandatory `boot` catalog root from Host cwd. Cold Host with an empty registry lists the workspace root only.

`read_pipeline`, `validate` and `start_run` use the Host workspace root when `project_root` is omitted. Write tools (`write_pipeline`, `write_stage`, `write_task`, `import_task`) write into the Host workspace when `project_root` is omitted, never the Host's working directory. Their results include `project_root` (the wire id) and `project_path`; pipeline writes also include `console_url`. `start_run` returns `project_root`, `project_path` and `console_url`, `get_run` returns `console_url`, and `POST /api/runs` responses include `project_root` and `project_path`. Console run, task, agent and function URLs cannot carry a project, so use the `project_root` field from the result. `read_pipeline` with no `project_root` reads the workspace and, unlike the write tools, still reads a read-only registered root. `save_function` and `save_agent` still write to the Host's own project, not the workspace. Their results include `project_root`, `project_path` and `console_url`; the function and agent console routes take no project, so that link opens the default project's view and `project_root` is the reliable field.

**Path contract (MCP / remote HTTP / A2A sharing the helper):**

- Pipeline/task paths must be **catalog-relative** under a known root (absolute pipeline/task paths → `absolute_path_not_allowed`). Error body keeps `code` + `registered_roots` and explains the remedy: relative under `project_root`; local CLI may pass absolute paths and auto-register.
- Unknown absolute `project_root` → `unknown_project_root` (listing and path resolution agree; the Host does **not** invent a request-scoped root).
- `..` / realpath escape of the selected root → `path_outside_project_root`.

**MCP vs CLI paths:** MCP/HTTP require catalog-relative paths under `project_root`. Local CLI may pass absolute paths and auto-registers the project folder.

**Registration:** Trusted local clients (CLI / loopback + control token) call `POST /api/projects` with `{ "project_root": "/abs/path" }` to ensure a folder into the registry. Remote MCP and non-loopback HTTP cannot ensure arbitrary paths (`ensure_project_not_allowed`). After ensure, remotes may `start_run` with that absolute `project_root` and catalog-relative paths. `DELETE /api/projects?project_root=/abs/path` removes the request owner's registration under the same rule (`remove_project_not_allowed` otherwise, `project_not_registered` when it had none); the folder need not still exist. A registered folder this Host cannot read is listed in `GET /api/catalog/roots` with `available: false` and `unavailable_reason`, and the console never picks it as its default project. Local `sf run` ensure-then-starts automatically — see [CLI reference](cli-reference.md#sf-run).

**Browse requirements:** `list_catalog` with `kind: pipelines` / `list_catalog` with `kind: tasks` need a **registered or seeded** root with a readable `stageflow.yaml` at that root. Git is **not** required for discovery — a non-git folder with a manifest browses the same way after ensure.

### Skills cwd vs catalog `project_root` {#skills-cwd-vs-catalog-project-root}

`STAGEFLOW_OPERATOR_CWD` (and the operator skills catalog) is the Host's skill-resolution checkout — set before the service first starts. It is **not** the same as catalog membership or MCP `project_root`. Pipelines and tasks list under **seeded ∪ registered** roots (`stageflow.yaml` at each root). Skills resolve under the operator cwd; listing and `start_run` paths resolve under the selected catalog `project_root`.

## Tools

The Host exposes **60** MCP tools. The previous 124 per-endpoint names are removed with no aliases. Merged tools pick behavior with flat fields:

### Toolsets {#toolsets}

Each tool belongs to one **toolset**. A client that connects to `/mcp` with no `toolsets` query receives only the **core** toolset (18 tools: discover, author pipelines and tasks, start and watch runs, read outputs, count runs, wait, answer gates, cancel a runaway run, and decide a feedback-loop wait). Add named toolsets with a `toolsets` query on the MCP URL; **core is always included**.

| Toolset | Role |
|---------|------|
| `core` | Always loaded (see above) |
| `runs` | Abandon stages, delete runs, garbage-collect |
| `catalog` | Import tasks, probe project MCP servers |
| `agents` | Project agent CRUD, chat, approvals |
| `evals` | Eval and dataset authoring, runs, review, triage |
| `functions` | Reusable JavaScript functions |
| `triggers` | Trigger CRUD, fire, and `publish_channel` |
| `connections` | Host send channels |
| `memories` | Host memories and cards |
| `artifacts` | Publish, read and delete artifacts. Off unless the URL asks for it, same as `functions` and `memories` |

**Parse rules.** `toolsets` is comma-separated; names are trimmed and lowercased; duplicates collapse. An empty or missing value means core only. `all` anywhere selects every toolset (all 64 tools). Repeated `toolsets` parameters merge. Any unknown name fails the whole request with HTTP **400** and a JSON-RPC error body `{ "jsonrpc": "2.0", "error": { "code": -32000, "message": "…" }, "id": null }` listing valid names (`core`, the table above, and `all`).

**Session binding.** The selection is fixed when a **stateful** session starts at `initialize`. Later requests on that session ignore their query string — sending `?toolsets=all` on a follow-up `tools/list` or `tools/call` does **not** upgrade a core-only session. Open a **new** session (new `initialize` against a URL that includes the toolsets you need), or use the reconnect URL from `get_started`. In **stateless** mode (`sf mcp --mcp-stateless`), each request is parsed again. Toolsets are not permissions: they only change what the external MCP endpoint registers for that session. The toolkit recorder, agent grants, Guide, and eval gates still see the full registry.

**Discovery.** On a partial session, `get_started` lists unloaded toolsets with titles and a reconnect URL that adds each toolset. Call `get_started` after connect when the client only loaded core.

**Console.** Settings → **MCP server** lists toolsets from the same catalog the agent permissions picker uses. Core is always on; check optional toolsets to build the URL and `.cursor/mcp.json` snippet. The URL is not persisted — copy it into the client and reconnect to apply.

The 18 core tool names are: `get_started`, `list_catalog`, `validate`, `read_pipeline`, `write_pipeline`, `write_stage`, `write_task`, `start_run`, `get_run`, `run_stats`, `get_stage`, `run_files`, `wait_run`, `stage_action`, `cancel_run`, `list_waiting`, `answer_gate`, `decide_feedback_loop`.

| Field | Role |
|-------|------|
| `kind` | Catalog listing or validation target (`list_catalog`, `validate`) |
| `view` | Read projection on a resource (`get_run`, `get_stage`, `run_files`, `read_pipeline`, agent/function/eval reads) |
| `action` | Operation on a merged write tool (`stage_action`, `save_dataset`, `review_eval_results`, `decide_agent_action`) |
| `mode` | `create` or `update` on every `save_*` and `write_*` tool |

A **grant** or eval reference to a tool name covers **every mode** of that tool (for example `start_run` includes pipeline start, stage start, and rerun). The old→new map is `src/toolkit/toolRenames.ts`.

### Tool list shape (MCP clients) {#tool-list-shape}

`tools/list` annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) come from `TOOL_META.risk` (`read` / `write` / `destructive` / `external`). Listed `inputSchema` values have no `$schema` key. Tool descriptions say what the tool does; they do not cite `/api/*`. Size and shape are guarded by `tests/mcp.toolsList.test.ts`.

### Agent tools {#agent-tools}

Project agents use the same service as [Agent API](agent-api.md#routes). Errors return `{ "code", "message", "issues"? }` with stable `agent.*` codes.

| Tool | Input | Notes |
|------|-------|-------|
| `get_agent` | `list: true` **or** `id` + optional `view` (`definition`, `revisions`, `revision`, `diff`) | List agents or read one |
| `validate` | `kind: agent`, `definition` or `eval_id` path | Does not save |
| `save_agent` | `mode: create` **or** `mode: update` (+ `baseRevision`, `from_revision` to restore) | Create is always disabled |
| `set_agent_enabled` | `id`, `enabled: true` \| `false` | |
| `archive_agent` | `{ id }` | |
| `agent_chat` | `{ id, message, sessionId? }` | External; waits for the reply |
| `get_agent_session` | `list: true` **or** `id` + `sessionId` / list filters | Transcript and approvals |
| `stop_agent_session` | `{ id, sessionId }` | |
| `decide_agent_action` | `action: approve` \| `deny`, `id`, `sessionId` | Operator-only (`gates.decide`) |

See [Agents](agents.md) and [Agent API — CLI, MCP and REST](agent-api.md#cli-mcp-and-rest-side-by-side).

### Function tools {#function-tools}

| Tool | Grant | Notes |
|------|-------|-------|
| `get_function` | `functions.read` | No `id` lists the functions; with `id`, optional `view: revisions` \| `revision` (`revision` needs the `revision` number); optional `project_root` |
| `save_function` | `functions.write` | `mode: create` \| `update`; `copy_from` duplicates |
| `test_function` | `functions.test` | Mock by default; `real: true` for live resources. `input` is the whole context (tool arguments go under `input.input`); for tool-kind functions you can pass `args` instead, wrapped like a real call |
| `delete_function` | `functions.cleanup` | Refuses while referenced |

Attaching functions still goes through `write_stage`, `write_pipeline`, and `save_agent`. See [Functions](functions.md) and [function-api](function-api.md).

### Eval tools {#eval-tools}

Eval MCP tools use optional `project_root`. Mocks and graders keyed on tool name cover every mode of a merged tool; see [Evals](evals.md).

| Tool | Notes |
|------|-------|
| `get_eval` | `list: true` or `eval_id` + `view` (`definition`, `calibrations`) |
| `validate` | `kind: eval` or inline `yaml` |
| `save_eval` | `mode: create` \| `update`; `source: sample` installs the sample. On create, optional `directory` is added to `catalog.evals` when not already scanned. |
| `save_dataset` | `action: create` \| `ops` \| `convert`. On create, optional `directory` is added to `catalog.datasets` when not already scanned. |
| `get_eval_run` | list or `eval_run_id`; `view: export` for export |
| `get_eval_results` | table or `case_id` for one row |
| `review_eval_results` | `action: label` \| `accept` \| `dismiss` on failure suggestions |
| `get_eval_failures` | `view: suggestions` \| `sort_status` |
| `run_eval`, `try_eval_case`, `sort_eval_failures`, `calibrate_eval_grader` | External / may cost money |
| `cancel_eval_run`, `delete_eval_run` | |

### Catalog discovery and validation

| Tool | Modes |
|------|-------|
| `get_started` | Operator orientation (read, operator-only) |
| `list_catalog` | `kind`: `pipelines`, `tasks`, `skills`, `models`, `providers`, `mcp_servers`, `health` |
| `validate` | `kind`: catalog paths, `draft`, `agent`, `eval`, `connection_recipient`; `preflight: true` for live checks |
| `read_pipeline` | `view: package` (default) or `dag` |
| `write_pipeline` | `mode: create` \| `update`. Create fills inline stage defaults (`io`, `model`, `entry`, route `on:` aliases) that hand-written YAML and inline `start_run` must declare yourself — see [YAML catalog](yaml-catalog.md). |
| `write_stage` | `mode: create` (`path` or `pipeline_directory` for standalone), `patch: true`, or `form: content` update |
| `write_task` | `mode: create` \| `update`; omit `path` for standalone tasks (`directory` + `id` on create; a Host started with `fileChoice: false` picks `directory`, and `pipeline_directory`, `filename` and `directory` of `write_stage`, `write_pipeline` and `import_task`). Standalone `body` / `patch` accept `goal`, `context`, `constraints`, `checkout` (string or `{ branch, base }` — only `branch` and `base`; other keys error), `repository`, `ref`, `run_branch_template`, `git_identity` (object with `name` and/or `email` only; `{}` errors), and `input`; unknown keys error. `patch` null drops a field. REST `POST`/`PUT /api/tasks` uses the same keys at the top level. |
| `import_task` | GitHub issue → task (external) |
| `probe_project_mcp` | Connect probe (external) |

Workshop Author profile tools keep names like `write_pipeline` with `mode: create` and `write_stage` with `patch: true`; they are not Host MCP tools.

### Runs, files, and control

| Tool | Modes |
|------|-------|
| `start_run` | Exactly one of `pipeline`, `stage`, or `from_run` (+ task shapes as before). `from_run` starts a new run from the **current** pipeline file (inline runs reuse stored `pipeline_body`), the source run's snapshotted task, and run-supplied skills copied from the source workspace; optional `pinned: true` keeps the source repository ref/SHA (the pipeline is still the current one). `stage_action` `retry` on the same run keeps the run's pinned [catalog revision](catalog-revisions.md#how-runs-use-revisions), if it has one. |
| `get_run` | Omit `runId` to list; `view: export` to export |
| `run_stats` | Counts by status. `group_by`: `day` (default), `week`, or `pipeline`. `since` defaults to 30 days before `until`; `until` defaults to now. Optional `pipeline`, `status`, and `timezone` (IANA, default UTC). Buckets use `created_at` and include empty days and weeks. Eval-origin runs are omitted. More than 366 days, 104 weeks, or 50 pipelines is capped (`capped` and `cap_note`). |
| `get_stage` | `view`: `events`, `log`, `envelope`, `verification` |
| `run_files` | `view`: `artifact`, `changes`, `diff`, `file` |
| `wait_run` | Long-poll until terminal (`succeeded`, `failed`, `cancelled`) or waiting. A client disconnect aborts the wait, not the run. When the Host shuts down during the wait the call returns `status: 503`, `code: host_shutting_down` |
| `stage_action` | `action`: `retry`, `resume`, `recover`, `stop_recovery`. `retry` and `recover` return once the new attempt is scheduled; follow with `wait_run` or `list_waiting`. |
| `cancel_run` | `runId`, `reason` (required, stored as `cancel_reason`). Never-started stages end `skipped`; stages that had started end `failed` with the cancel reason. |
| `abandon_stage` | Destructive cleanup |
| `delete_runs` | One `runId` or `gc: true` (+ `execute` to apply GC) |
| `list_waiting` | `detail: full` (default) or `summary` |

### Gates {#decide_feedback_loop}

`answer_gate` and `decide_feedback_loop` stay separate tools (operator-only, `gates.decide`). See [HITL](hitl.md).

**`answer_gate`** — deliver an operator answer for a waiting stage (`runId`, `stageId`, `answer` matching the prompt kind). An answer larger than 64 KiB of JSON is refused with `status: 400` and an `ANSWER_TOO_LARGE` error.

**`decide_feedback_loop`** {#decide_feedback_loop} — resolve a feedback-loop `wait_for_human` decision (`decision`: `extend` \| `continue` \| `abandon`, optional `loopId`, `reason`).

Compose with `wait_run`: when `waiting_kind` is `feedback_loop_decision`, call `decide_feedback_loop`; otherwise `answer_gate`.

### Triggers, connections, memories

| Tool | Notes |
|------|-------|
| `get_trigger` | list or `id` |
| `save_trigger` | `mode: create` \| `update`; `enabled_only` toggles enablement. On create, `directory` defaults to `triggers` and is added to `catalog.triggers` when not already scanned (not `.` unless `.` is already a root). Responses may include `warnings` when the manifest could not be updated. |
| `fire_trigger` | External |
| `publish_channel` | `target` (`pipeline:<path>` or `agent:<id>`), `channel`, optional `revision` (pipeline hash or agent revision number) and `project_root`. Without `revision`, compiles the pipeline's files or takes the agent's current revision. Returns `{ target, channel, revision, updated_at, compiled }`. Codes: `channel.reserved`, `channel.invalid_name`, `revision.not_found` (404), `agent.not_found`, `agent.invalid` (the agent file has an invalid edit), `agent.sync_failed`, `revision.storage_failed`. See [Revisions and channels](yaml-catalog.md#revisions-and-channels) |
| `get_connection` | Lists connections |
| `save_connection` | `mode: create` \| `update` |
| `test_connection`, `remove_connection` | |
| `get_memory` | list or `id` |
| `save_memory` | `mode: create` \| `update`; `card: true` replaces one card |
| `delete_memory_card` | Destructive |

### Artifact tools {#artifact-tools}

Toolset `artifacts`. A bare `/mcp` session does not load it. Groups: `artifacts.read` (read), `artifacts.write` (write), `artifacts.refresh` (external), `artifacts.cleanup` (destructive).

| Tool | Grant | Parameters and result |
|------|-------|------------------------|
| `get_artifact` | `artifacts.read` | `list: true` with `kind`, `owner`, `tag`, `status` (`available` or `expired`), `live`, `scope` (`project` or `session`; the default omits session artifacts), `sort` (`updated`, `title`, `size`), `order`, `project_root`, `limit` (1–100, default 50), `cursor`. Returns `{ artifacts, next_cursor }`. `q` is passed to the same list search as the index (title, description, tags, summary, id, and owner). Or `key` (`<ownerKey>/<id>`) with `view`: `record` (default; optional `version`), `versions`, `content`, `data`. `content` returns text for text kinds, capped at 200 KiB on a character boundary with `truncated` and `size_bytes` (the full size). Images include `base64` only at or under 256 KiB; larger images return `artifact.content_too_large_for_mcp` (use the console or CLI). `data` on `live.declarative` returns `{ status, snapshots, last_refreshed_at, last_error_code, errors, truncated }` and does not run functions. Snapshot JSON is capped at 200 KiB. Over the cap, the largest values are dropped first: those snapshots have `truncated: true`, `value: null`, and `size_bytes`. A static artifact is `artifact.not_live`. An expired artifact is `artifact.content_unavailable`. Hidden artifacts are omitted. |
| `save_artifact` | `artifacts.write` | Same body as publish: `owner` (`stage` with `pipeline` and `stage`, or `agent` with `agent`), `project_root`, `id`, `kind`, `title`, optional `description`, `tags`, `summary`, and `content` or `content_base64`. `live.declarative` and `live.html` also take `manifest`. Returns `{ key, version, unchanged, project_root, url }`, where `url` opens the artifact in the console with its project. The same bytes keep the version. Source stored is `mcp`. Same size and shape caps as publish. |
| `refresh_artifact` | `artifacts.refresh` | External. `key`, optional `project_root`, optional `binding_ids` (REST refresh uses `bindingIds`). Runs the live bindings and returns `{ status, snapshots, last_refreshed_at, last_error_code, errors, truncated }`. Snapshots may include `source` (`executed` or `cache`). A full executor queue adds `retry_after_seconds` (30). `ifStale` is a REST and CLI option, not an MCP argument. Snapshot values share the 200 KiB cap; a dropped value is `null` with per-snapshot `truncated: true` and `size_bytes`. A static artifact is `artifact.not_live`. An expired artifact is `artifact.content_unavailable`. |
| `delete_artifact` | `artifacts.cleanup` | `key`, optional `project_root`. Removes every version. Irreversible. An indexed artifact is `artifact.not_deletable`. |
| `promote_artifact` | `artifacts.write` | `key`, optional `project_root`. Clears expiry on a session artifact and sets its scope to `project`. An artifact that is not session-scoped is `artifact.not_session`. An expired one is `artifact.expired`. |

There is no tool to approve or revoke declared live HTML origins. That is deliberate: only an operator can approve, from the console or `sf artifact approve-origins`. `save_artifact` can publish a manifest that declares origins. Those origins stay blocked until a person approves them. A publish with declared origins returns a warning that they need approval in the console before they take effect.

Read calls do not write. `project_root` is the catalog wire id, and omitting it when the owner and id exist in more than one project returns `artifact.ambiguous` with `project_roots`.

| Code | When |
|------|------|
| `artifact.invalid_id` | id or key is missing, contains `::`, or is not a slug |
| `artifact.invalid_kind` | kind is not a static kind |
| `artifact.invalid_shape` | body failed validation (`issues` lists paths) |
| `artifact.invalid_filter` | `sort`, `order`, `kind`, `tag`, `live`, or `status` is not a list filter |
| `artifact.too_large` | content is over 5 MiB |
| `artifact.not_found` | key or version does not exist, including a hidden artifact |
| `artifact.ambiguous` | owner and id exist in several projects and `project_root` was omitted (`project_roots`) |
| `artifact.not_deletable` | delete of an indexed artifact |
| `artifact.not_live` | `view: data` |
| `artifact.content_too_large_for_mcp` | image content over 256 KiB |
| `artifact.store_unavailable` | the index database is not open |
| `invalid_arguments` | the tool arguments failed the input schema |

Full parameter and REST parity for each family remain in [Agent API](agent-api.md), [Evals HTTP API](evals.md#http-api), and [function-api](function-api.md). The rename table in `docs/plans/2026-11-14-1206-refactor-mcp-tool-consolidation-plan.md` lists every old name.

## Cursor configuration

Add an MCP server entry pointing at the Streamable HTTP URL while `sf ui` or `sf mcp` runs. Use **Settings → MCP server** to copy the URL with your toolset choices, or start from bare `/mcp` for core only. For example:

```json
{
  "mcpServers": {
    "stageflow": {
      "url": "http://127.0.0.1:3847/mcp"
    }
  }
}
```

Exact config shape depends on your MCP client version. Prefer session-capable Streamable HTTP clients. Use `--mcp-stateless` / `STAGEFLOW_MCP_STATELESS=1` only for test/debug clients that cannot send session headers. The host rejects non-localhost `Origin` / `Host`, so use `127.0.0.1` (or `localhost`) in the URL.

## Error codes

Network errors from `/mcp` and `/api/*` include a stable snake_case `code` alongside the human `error` message. Minimum codes:

| Code | Meaning |
|------|---------|
| `unknown_project_root` | Filter or path targeted a root outside registered ∪ seeded (no invent) |
| `absolute_path_not_allowed` | Absolute path from a network caller |
| `path_outside_project_root` | `..` or realpath escape of the selected root |
| `catalog_root_unreadable` | Root listed but not readable |
| `ensure_project_not_allowed` | `POST /api/projects` from remote / non-trusted client |
| `config_invalid` / `config_unknown_key` | HostConfig validation |
| `capability_disabled` | The Host operator switched this feature off (`capability` names it). See [Host capabilities](host-capabilities.md) |
| `provider_not_configured` | Boot/provider credential failure |
| `a2a_configuration_error` | A2A registry/config failed |
| `untrusted_config_origin` | Workspace config refused |
| `mcp_setup_changed` | Stage failure on retry: an MCP server's command, url or `args` differ from when the run started. See [catalog revisions](catalog-revisions.md) |
| `command_not_on_path` | Doctor / MCP command missing |
| `not_ready` | `/readyz` failing check |
| `busy_capacity` / `busy_checkout` / `aborted` | Unchanged admission codes |
| `EVAL_*`, `FILE_CHANGED`, `DATASET_NOT_FOUND` | Eval request errors (`EVAL_INVALID`, `EVAL_RUN_ACTIVE`, `EVAL_ENGINE_UNAVAILABLE`, `EVAL_NODE_TOO_OLD`, `EVAL_NOT_FOUND`, `EVAL_RUN_NOT_FOUND`). See [Eval tools](#eval-tools) |
| `invalid_arguments` | Merged-tool argument / mode rejection (`isError: true` tool text `{ code, message, status: 400 }`) before the handler runs |
| `internal_error` | Uncoded internal failure |

## CLI-only capabilities (decision table)

In a container, anything that is CLI-only means `docker exec`. A remote harness holding a control token cannot run those commands. This table is the negative surface: what is deliberately **not** an MCP tool, why, and what to use instead. Literal `docker exec` lines for every exec-only row live in [Docker and self-hosting — CLI via docker exec](docker.md#cli-via-docker-exec).

| Capability | Decision | Reason / substitute |
|------------|----------|---------------------|
| `sf graph` | **Not MCP.** Use `read_pipeline` with `view: dag` (definition DAG) or `get_run` / `pipeline_track` (per-run shape). | `sf graph` is a human terminal ASCII render of the same resolved DAG. A second rendering tool would spend MCP context on data the harness already has as JSON. |
| `sf migrate-yaml` | **`docker exec` / laptop only.** | Rewrites checkout YAML in place and shells `git status` to refuse dirty trees. An API that mutates a caller's repository from a request crosses the "repository content is untrusted input" line. Authors migrate before commit. |
| `sf skills install` | **`docker exec` / image bake only** for durable host skills. Prefer **run-scoped skills** on `start_run` (`skills` param) for harnesses. | Install copies into `.pi/skills` on disk (operator or derived-image path). Harnesses should ship skill bytes with the start call — not install into the container. Use `list_catalog` with `kind: skills` to inspect resolution (run \| checkout \| host). |
| `sf eval engine install` | **`docker exec` / laptop only** (the Docker image bakes the engine in). | It runs `npm install` of a ~1.2 GB package into `$STAGEFLOW_HOME/eval-engine/`. A network call that installs software is not something a tool request should trigger. A missing engine makes `run_eval` fail `EVAL_ENGINE_UNAVAILABLE`. |
| `sf a2a validate` / `list` / `add-caller` | **`docker exec` only** for file-based validate and `add-caller`. Read surface: `GET /api/a2a/status` (`read` scope). | These read or write the deployment file directly. |
| `sf a2a enable` / `caller` / `publication` / `reload` | **Not MCP.** HTTP management API under `/api/a2a` (`read` for GET, `manage` otherwise), also reachable from the CLI. See [A2A — management API](a2a.md#management-api). | Changes apply live (no restart). A caller token is returned once, so it is a console/CLI action, not a tool result an agent harness would keep. |
| Provider login — API key | **No MCP login tool.** Configure at Host boot via `STAGEFLOW_PROVIDER_<ID>_API_KEY` / `_FILE` ([Providers](providers.md#non-interactive-host-boot-credentials)). | Container path is env/file at boot (Slot 7), not an interactive MCP call. `list_catalog` with `kind: providers` remains read-only inspect. |
| Provider login — OAuth | **`docker exec` only.** | Terminal- or browser-driven flow; no headless paste-code API. Once-per-deployment operator action. |
| `sf export-run` / `sf debug-run` | **Remote when Host is up:** MCP `get_run` with `view: export` and HTTP `GET /api/runs/<id>/export` (read) for a single-run export. Debug bundle: HTTP `GET /api/runs/<id>/debug-bundle` (read) or CLI `sf debug-run` (no MCP tool). Whole-instance: `GET /api/export`. | CLI/`docker exec` remains available for scripts or when the Host is down. |

There is no MCP `exec`, web terminal, or shell tool — `docker exec` is the supported operator escape hatch ([Docker](docker.md#cli-via-docker-exec)).

## Limitations

- Cancel signals workers via process-group kill (SIGTERM, then SIGKILL escalation) so agent grandchildren are included; use `cancel_run` for run-level cancel (`wait_run` abort cancels only the wait; `abandon_stage` is per running stage only)
- `start_run` with `stage` access is unrestricted for any authenticated caller of this host (no publish/allowlist step); it has no `start_run` with `from_run` support (no stored `pipeline_path`, the same constraint an inline `start_run` pipeline has)
- REST `POST /api/runs` is path-pipeline-only; inline pipelines are MCP-only (see `start_run` REST asymmetry)
- No catalog listing resource in v1 (use `list_catalog` with `kind: pipelines` / `list_catalog` with `kind: tasks` / `list_catalog` with `kind: models`)
- No provider login/logout/OAuth, settings-write, or Stage MCP attach MCP tools (`list_catalog` with `kind: providers`, `list_catalog` with `kind: models`, and `list_catalog` with `kind: mcp_servers` are read-only catalog inspect; `probe_project_mcp` connects outbound and carries `external` annotations). Catalog writes are standalone `write_task` (omit `path`), pipeline-package `write_task`, `import_task`, standalone `write_stage` (`pipeline_directory`), `write_stage` with `mode: update`, `form: content`, and `validate` with `kind: draft`, plus the pipeline package tools. See [CLI-only capabilities](#cli-only-capabilities-decision-table)
- No MCP tool for debug-bundle / `sf debug-run` (use HTTP `GET /api/runs/<id>/debug-bundle` or CLI)
- Default `get_run` / run resource read stay lean (no stage event streams or verification evidence) and include `total_cost_usd` and `total_tokens` plus per-stage `cost_usd` / `definition_id` when the store has them; use `get_stage` with `view: events`, `log`, `envelope`, or `verification` for detail
- Tools return JSON text content blocks, except `run_files` with `view: artifact`, which may return an MCP image content block for known image extensions
- One MCP/UI host per project root (do not run `sf ui` and `sf mcp` as peer writers)

## See also

- [YAML catalog — Stage MCP](yaml-catalog.md#stage-mcp) — project `.mcp.json`, Settings inspect, and stage `mcp` names (not this host)
- [Operator console](operator-console.md) — starts MCP alongside the UI
- [HITL](hitl.md) — gate kinds and answer shapes
- [CLI reference](cli-reference.md) — `sf ui`, `sf mcp`, `sf validate`, `sf run-stage` (the 1:1 CLI counterpart of `start_run` with `stage`), and host-down `sf runs` (inspect / wait / answer / feedback-decide / retry / resume / abandon / cancel / delete / gc / rerun). CLI `sf runs` is not a 1:1 MCP tool list; it does not clone catalog listing (`list_catalog` with `kind: pipelines` / `list_catalog` with `kind: tasks` / `read_pipeline` with `view: dag`).
- [Docker and self-hosting](docker.md#cli-via-docker-exec) — literal `docker exec` for CLI-only ops and worktree escape hatch
- [YAML catalog — Feedback loops](yaml-catalog.md#feedback-loops) — `feedback_loop` / `replay_safe` policy
- [CI / headless](ci.md) — MCP not used in CI jobs
- [Envelopes](envelopes.md) — artifact paths returned by `get_run` / `get_stage` with `view: envelope`
