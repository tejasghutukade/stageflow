---
layout: default
title: Data Directory
---

# Data directory

Stageflow keeps the SQLite run store, run workspaces, Host Pi agent files, and related state under one **durable root**. Override it with `STAGEFLOW_HOME`. When unset, the default is `~/.stageflow`.

The operator auth file is `<credential-root>/agent/auth.json`. `STAGEFLOW_CREDENTIAL_HOME` sets that root to a directory. When it is unset, the root is the host user's `~/.stageflow`. A job-local data directory is its own operator when `STAGEFLOW_CREDENTIAL_HOME` is set to that directory. Docker and the release and publish workflows set the override. [`scripts/start-ui-local.sh`](../scripts/start-ui-local.sh) leaves it unset, so that server shares the machine operator store. When an existing login lives under a non-default data directory, set `STAGEFLOW_CREDENTIAL_HOME` to that directory.

The Host is **machine-global**. Catalog roots are the **workspace** catalog (`workspace/`) plus **registered** absolute project folders stored in the durable SQLite store (not only past-run history). `sf ui` registers the directory it was started in. `sf mcp` does not. Local `sf run` registers its resolved project folder before start. Remote MCP/HTTP may only use already-registered or seeded roots. See [MCP — catalog roots](mcp.md#catalog-roots-and-project_root) and [CLI — `sf run`](cli-reference.md#sf-run).

Per-project settings stay at `<git-root>/.stageflow/settings.json`. They are not the run store.

See also [CLI reference — Storage locations](cli-reference.md#storage-locations) and [Providers](providers.md).

## Layout

| Path under `$STAGEFLOW_HOME` | Keep / disposable | Notes |
|------------------------------|-------------------|-------|
| `host.lock` | disposable | Pid, URL and a heartbeat of the Host using this directory. Only one Host may run per data directory, also across containers or machines that share the volume; a second one is refused. The Host rewrites `heartbeatAt` every 2 seconds. A lock from another hostname whose heartbeat keeps advancing, or whose URL answers, is live; one whose heartbeat has not changed for 6 seconds (3 intervals) is stale. Removed on shutdown; a lock left by a crashed Host is replaced at the next start (immediately on the same host, within about 6 seconds from another container) |
| `update.lock` | disposable | One apply at a time. Separate from `host.lock`. Holds the update id, the Host pid, and the start time. Present from the moment an apply is accepted until it is cancelled, times out while draining, or fails before hand-off. A hand-off leaves it in place for the updater, which removes it when the update succeeds or fails |
| `update-cache.json`, `update-skip.json` | disposable | Cached release-check result and skipped version for [Updates](updates.md) |
| `updates/<update-id>/` | disposable | One directory per apply. `journal.json` is the apply journal (id, from/to versions, install method, step, launch spec with argv, cwd, attached or detached, and the Host URL, backup path, global prefix, timestamps, outcome). It is replaced atomically and never contains environment values. `updater.mjs` is the copy of the detached updater taken out of the package before install. `update.log` is that updater's log (install output and the step lines). `progress.json` is migration progress the new Host writes while `STAGEFLOW_UPDATE_PROGRESS_FILE` points here: a timestamp and a migration number, nothing from the environment. `backup.tar.gz` is the pre-install backup: `state.db`, `identity/consumer-identity.db` when that database exists, and `settings.json`. Credentials and artifact bytes are left out. The last three update directories are kept. Full guide: [Updates](updates.md) |
| `host-id` | disposable | Random id `/livez` reports as `home_id`, so `sf ui` can tell this directory's Host from another |
| `state.db` (+ `-wal`, `-shm`) | **keep** | Run store (SQLite, WAL mode), including the durable **projects registry** and the agent tables ([agent](agents.md#storage)): `agent_definitions`, `agent_revisions`, `agent_sessions` (eval conversations are rows here with `source = 'eval'`, hidden from agent lists and removed with their eval run), `agent_messages`, `agent_turns`, `agent_spans`, `agent_eval_scores`, `agent_approvals`, `agent_executed_payloads`, `agent_outbound_sends`, `agent_deliveries`, `agent_schedules`, `timers` (durable timers for schedule triggers, GitHub polls and agent schedules; an overdue schedule fires once after a restart), and the eval tables (`eval_runs`, `eval_cases`, `eval_results`, `eval_grades`, `eval_result_reviews`, `eval_result_tags` and their support tables), and the artifact index (`artifacts`, `artifact_versions`), `inbound_events` (webhook delivery ids and agent inbound messages; a repeated delivery does nothing; rows older than 30 days are pruned), and `function_invocations` (pruned to `STAGEFLOW_FUNCTION_HISTORY_DAYS`, default 30, and the newest `STAGEFLOW_FUNCTION_HISTORY_MAX_ROWS`, default 50,000). Agent YAML stays in the project; only history is here. Indexed artifact bytes stay in the run workspace; see [Artifacts](artifacts.md) |
| `settings.json` | **keep** | Global settings (credential source, concurrency, the Workshop model, …). Host-wide: on a Host serving several owners, these are the Host's, and another owner's Workshop model is in `owners/<digest>/preferences/` |
| `owners/<digest>/preferences/` | **keep** | On a Host serving several owners, the Settings Workshop model of an owner other than the Host owner. Included in [`sf archive`](cli-reference.md#sf-archive) without `--include-secrets` |
| `agent/auth.json` | **keep** | Operator auth file when this directory is the credential root |
| `agent/models.json` | **keep** | Model routing and provider pins, beside the operator auth file. It can also hold `apiKey` and request `headers`, so a default [`sf archive`](cli-reference.md#sf-archive) copies it with those removed (the manifest notes it); `--include-secrets` copies it as it is |
| `telemetry.json` | **keep** | [Product telemetry](telemetry.md) consent: on/off choice, when you decided, which prompt version you answered, and the random Install ID. Mode `0600`. No usage data is stored here or anywhere else on disk. **Not included in [`sf archive`](cli-reference.md#sf-archive)**: consent and the Install ID belong to this machine, so a restored Host asks again. |
| `connections.yaml` | **keep** | Host-level [communication channel](channels.md) connections (provider settings, `env:`/`store:` secret references; never a secret value). A project-root `connections.yaml` or `STAGEFLOW_CONNECTIONS_FILE` can replace it. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `owners/<digest>/connections.yaml` | **keep** | On a Host serving several owners, the channel connections of an owner other than the local owner: one file for all its projects, written by `/api/connections`, with `store:` secret references only (`env:` references never resolve for that owner). `<digest>` is the first 32 hex characters of the SHA-256 of the owner id. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `memories/<id>/` | **keep** | One [memory](yaml-catalog.md#memories) the host keeps, of the local owner. On a Host serving several owners, another owner's memories are under `memories/.owners/<owner id>/<id>/`, and each owner lists, reads and attaches only its own. `memory.yaml` stays version 1 (`id`, `version`, `description`). `body.md` is the cover page. Cards live beside it: the file name is a hash of the key, and the key is stored in the card. One previous cover (`.body.md.prev`) and one previous card copy may sit in the same folder. Replacing the cover does not delete cards. A Host given `stores.memories` writes none here. Created in the console, then attached by memory id from a pipeline or an agent. Pipelines and agents store that id only. There is no project copy. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `identity/` | **keep** | [Consumer identity](consumer-identity.md#turn-identity-on-from-the-console) when the Host manages it: `consumer-identity.db` (people, access, sessions, conversation bindings, replay protection and the activity log, one database per Workspace) and `settings.json` (policy engine choice and the order API address and audience; no secret). Directory `0700`. **Not included in `sf backup`**; [`sf archive`](cli-reference.md#sf-archive) copies `consumer-identity.db` consistently (and `identity-secrets.json` with `--include-secrets`). The database also holds OIDC client secrets and provider refresh tokens; an archive made without `--include-secrets` removes those from its copy and says so in the manifest. |
| `identity-secrets.json` | **keep** | Order API credential and the signing key private half, mode `0600`. Lives in the credential root. Plaintext, same trust level as `channel-secrets.json`. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `a2a.yaml` | **keep** | Host-level [A2A](a2a.md) configuration (public URL, callers, published pipelines; never a token). Written by the A2A management API and `sf a2a`. A project-root `a2a.yaml` or `STAGEFLOW_A2A_CONFIG` can replace it. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `owners/<digest>/a2a.yaml`, `owners/<digest>/identity/` | **keep** | On a Host serving several owners, the [A2A](a2a.md) configuration and the consumer identity settings and database of an owner other than the Host owner. Same formats as the Host owner's. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `channel-secrets.json` | **keep** | Secrets typed into the console Connections page, mode `0600`. Also holds the SHA-256 digests of A2A caller tokens (`a2a-caller.<id>` entries; the token itself is never stored). Lives in the credential root (this directory when it is the credential root). Plaintext, same trust level as `agent/auth.json`. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `owners/<digest>/channel-secrets.json`, `owners/<digest>/identity-secrets.json` | **keep** | On a Host serving several owners, the channel (trigger secrets included) and identity secrets of an owner other than the local owner, in the credential root. `<digest>` is the first 32 hex characters of the SHA-256 of the owner id. Same format, modes and trust level as the local owner's files. **Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive).** |
| `.stageflow/channel-sends.json` | **keep** | Per-workspace send ledger for channel messages (hashes and outcomes, never message text). Keeps an uncertain send from being repeated after a restart. Records older than 30 days are pruned. An embedded Host can keep this and `email-submissions.json` in `stores.sends`, and `email-events.json` in `stores.mailboxes` ([Embedding a Host](embedding-a-host.md#sends-and-mailbox-progress)). |
| `agent/` | **keep** | Host Pi agent directory (`PI_CODING_AGENT_DIR` for the Host process). OAuth tokens for MCP servers you signed in to live in `agent/mcp-oauth-encrypted` (AES-256-GCM) |
| `agents/pi-sessions/` | **keep** | Pi session files for [agent](agents.md) conversations (one per agent session; history and costs are in `state.db`). A transcript only, never read back; a Host with an injected agent store writes none |
| `agents/author-sessions/` | **keep** | Agent Author sessions and unsaved drafts of the local owner, one folder per session. Another owner's are under `owners/<digest>/agents/author-sessions/`. A Host given `stores.authorSessions` or `stores.drafts` writes none |
| `agent/mcp-cache.json` | disposable | Tool lists cached from the last successful MCP connect or Check |
| `mcp/.mcp.json` | **keep** | MCP servers added in Settings → Project MCP (on a Host serving several owners, another owner's are under `owners/<digest>/mcp/`), merged over the project `.mcp.json`. Holds `${NAME}` references, never token values. Not included in `sf backup`; included in [`sf archive`](cli-reference.md#sf-archive). See [MCP servers](mcp-servers.md). Mode `0600`, written atomically. A corrupt file is reported, never overwritten |
| `secrets/mcp-secrets.json` | **keep** | Write-only store for the values behind those `${NAME}` references (directory `0700`, file `0600`, plaintext at the same trust level as `channel-secrets.json`) |
| `secrets/mcp-oauth.key` | **keep** | Host key for the encrypted OAuth store (`0600`); `PI_MCP_ADAPTER_OAUTH_FILE_KEY` overrides it |
| `workspace/` | **keep** | The workspace catalog: pipelines and tasks that belong to no project (`stageflow.yaml` written on first start). A new install also gets `workspace/starters/`, copied once when a provider is first connected (see [Quick start — Starter pipelines](quickstart.md#starter-pipelines)); `workspace/.starters-pending` marks that the copy has not happened yet |
| `runs/` | disposable | Per-run workspaces, stage attempts, and artifact files. Slim, purge, and delete remove those files on the retention schedule. Indexed artifact rows stay in `state.db` and are marked expired; see [Artifacts](artifacts.md) |
| `artifacts/` | **keep** | Published artifact bytes. One directory per artifact key (`<sha256 prefix>/v<N>/` with the content file and `manifest.json`). Versions follow `STAGEFLOW_ARTIFACT_VERSIONS_KEEP`. Not removed when a run, agent, or pipeline is deleted. `sf backup` and `sf archive` copy published version directories (not `.staging-*`). A restore with those bytes swaps the tree in after the database copy. A restore without them leaves this directory in place and warns that rows may point at missing files. A backup restore reads the whole decompressed tar into memory before it writes files. The practical limit is 1.5 GiB of decompressed member bytes; a larger archive fails with `restore_failed` instead of running out of memory. See [Artifacts](artifacts.md#publishing) |
| `eval-engine/` | disposable | The eval engine installed by `sf eval engine install`: `eval-engine/<promptfoo-version>/` (about 1.2 GB, pinned version `0.124.0`). Re-installable. The Docker image bakes it in. See [Evals](evals.md#the-engine) |
| `eval-runs/` | disposable | Work directory of an eval run in progress (`eval-runs/<evalRunId>/`: generated engine config, results, logs). Removed when the run ends unless `STAGEFLOW_EVALS_KEEP_WORKDIR=1`. Eval results themselves are in `state.db` |
| `a2a-artifacts/` | disposable | A2A artifact bytes |
| `repos/` | disposable | Shared bare-clone cache (`repos/<host>/<owner>/<repo>.git`); Host-owned, used for repository-bound runs |
| `worktrees/` | disposable | Per-run checkouts (`worktrees/<runId>`); Host-owned, created on repository-bound start. When a run reaches `succeeded`, Stageflow may reclaim the worktree (keeping `run_branch`); the `checkout_root` column can still be recorded after the directory is gone. Failed/cancelled runs keep their worktrees until retention SLIM. |
| `cache/` | disposable | Reserved name; this release creates `cache/jiti` when the jiti MCP fallback runs |
| `tmp/` | disposable | Soft-default when `TMPDIR` / `TMP` / `TEMP` are unset or whitespace-empty at Host boot (`assertTmpdirUsable` creates `$STAGEFLOW_HOME/tmp` then asserts writability) |
| `backups/` | disposable | `sf backup` backups and `sf archive` archives (default output). Never copied into an archive |
| `restore-pending/` | disposable | Staged API restore archives + marker |
| `service.log` | disposable | Detached Host autostart log (stays at the root) |
| `workshop/builds/` | **keep** | Untitled Workshop drafts. One `{id}.json` per build (the draft package). Always under `$STAGEFLOW_HOME`: a build belongs to the owner of its project root, not to who made it. A Host given `stores.drafts` writes none |
| `workshop/sessions/` | **keep** | Workshop Author chat sessions (History / New): per-id directory with `session.json` (title, timestamps, transcript, `piSessionId`, optional `activeBuildId`) and optional `pi-session.jsonl`. The session points at a build; it does not embed the draft. The Host owner's are under `$STAGEFLOW_HOME`, another owner's under `owners/<digest>/workshop/sessions/`; [`sf archive`](cli-reference.md#sf-archive) includes both without `--include-secrets`. A Host given `stores.drafts` writes none |
| `guide/threads/` | **keep** | Guide chats: one folder per thread with `thread.json` (title, timestamps, messages and the chosen model). The Host owner's are under `$STAGEFLOW_HOME`, another owner's under `owners/<digest>/guide/threads/`. A Host given `stores.drafts` writes none. **Not included in `sf backup` or [`sf archive`](cli-reference.md#sf-archive).** |
| `workshop/autosave/` | disposable | Older Workshop WIP slots (draft package + chat messages). The studio uses builds. For git catalog projects this usually lives under `<git-root>/.stageflow/workshop/autosave/`; otherwise under `$STAGEFLOW_HOME/workshop/autosave/`. |

An embedded Host started with `createHost({ secrets })` reads and writes none of `channel-secrets.json`, `identity-secrets.json`, `owners/<digest>/*-secrets.json`, `secrets/mcp-secrets.json` and `agent/cursor-api-key`: those secrets live in its own source ([Embedding a Host](embedding-a-host.md#secrets)). `sf archive --include-secrets` copies only files, so it does not include them.

## Back up, archive or export?

| | `sf backup` | `sf archive` | `sf export` |
|---|---|---|---|
| Holds | The run store (`state.db`), settings, published artifact bytes under `artifacts/`, optionally provider credentials | Everything marked **keep** above: the run store, settings, workspace catalog, memories, connections, MCP servers, agent transcripts, Workshop drafts, identity, run files; secrets only with `--include-secrets` | Run records as NDJSON |
| Restore with | `sf restore` | `sf restore` (checks every file against the manifest first) | Not restorable |
| Use it for | Putting the run store back after a failure | A complete copy you own, moving to another Host, or keeping data after a workspace is deleted | Reading runs in other tools |
| Secrets | Credentials included unless `--no-credentials` | Left out unless `--include-secrets`; the archive is then marked and must be treated as a secret | None |

All three can run while the Host is up. A volume snapshot is not a substitute for any of them on a Host that is writing.

### Workshop: builds and sessions

| | `workshop/builds/` | `workshop/sessions/` |
|--|--------------------|----------------------|
| **Purpose** | The untitled draft | Durable Author chat (History / New) |
| **Contents** | Draft package JSON | Transcript + title/timestamps + `piSessionId` + optional `activeBuildId` |
| **Draft?** | Yes | No — `activeBuildId` names the build |
| **Root** | Always `$STAGEFLOW_HOME` | `$STAGEFLOW_HOME`; another owner's under `owners/<digest>/` |

History reopens the session and the build in `activeBuildId`. **New** starts a fresh session. Saved catalog YAML lives in the project (by default `workshop/<pipeline-id>/`), not in this directory. See [Workshop Author](workshop.md).

For the operator keep-table and why `cp state.db` is unsafe, see [Docker and self-hosting](docker.md).

Stage workers do **not** use `$STAGEFLOW_HOME/agent/` as their Pi agent directory. Each stage attempt binds `PI_CODING_AGENT_DIR` to a per-attempt directory under that run's workspace (`runs/<runId>/stages/<stageId>/attempts/<n>/.pi-agent`).

`models.json` sits beside the operator auth file. The Cursor key file is `<credential-root>/agent/cursor-api-key`. A usable `agent/auth.json` in a data directory is the store only when that directory is the credential root.

**Temp dir:** Host boot still requires a writable temp directory. If `TMPDIR` / `TMP` / `TEMP` are unset or whitespace-empty, Stageflow soft-defaults to `$STAGEFLOW_HOME/tmp` (creates it), then asserts writability. An explicit unwritable `TMPDIR` still fails with `tmpdir_unusable`.

Stage agents' Pi `read`, `write`, and `edit` tools deny paths whose real path is inside the durable root and outside that run's workspace (`stageflow_path_denied`). On repository- or path-bound runs, `checkoutRoot` (the Host worktree or checkout path) is **allowlisted** for those file tools so the agent can edit the bound tree; other durable-root paths (`state.db`, `agent/`, sibling worktrees) stay denied. That is defence in depth, not a sandbox — `bash` is not path-restricted.

## An embedded Host on a replaced disk

What a Host started with [`createHost`](embedding-a-host.md) keeps when its disk is replaced, for each **keep** row above. Anything kept outside the disk must be passed in: left out, it is a file under `$STAGEFLOW_HOME` or a project root, SQLite, or memory. Saved definitions, send records and email accounts are kept by absolute path, so mount the new disk at the same `$STAGEFLOW_HOME` and project paths.

| Keep row | What replaces it |
|----------|------------------|
| `state.db` | `stores.run` (runs, the projects registry, trigger state, evals, functions and A2A tasks), `stores.runEvents`, `stores.revisions`, `stores.timers`, `stores.inboundEvents`, `stores.artifacts` and `stores.agents`. Pass each one: with `stores.run` injected, several of the others default to memory, and without `stores.agents` there are no agents |
| `settings.json`, `owners/<digest>/preferences/` | `stores.drafts` keeps each other owner's Workshop model. **The Host-wide `settings.json` is not covered:** it stays with the Host, so what was saved there (concurrency, the Host owner's Workshop model, the update check choice) is lost. Set concurrency with `STAGEFLOW_MAX_CONCURRENT_RUNS`, the Workshop model with `model` in `stageflow.yaml` and the update check with `STAGEFLOW_UPDATE_CHECK` |
| `agent/auth.json` | Excluded: provider credentials are not one of the `secrets` namespaces. Pass `modelAccess`, which then owns the Host's model credentials |
| `agent/models.json` | Excluded for the same reason: with `modelAccess`, model routing is what its runtimes resolve |
| `telemetry.json` | Excluded: consent and the Install ID belong to one machine, so a Host on a new disk starts without them. `STAGEFLOW_TELEMETRY=0` keeps telemetry off |
| `connections.yaml`, `owners/<digest>/connections.yaml` | `stores.config`. The secrets they name are in `secrets` |
| `memories/<id>/` | `stores.memories` |
| `identity/`, `owners/<digest>/identity/` | `stores.identity` (the database and the settings) |
| `identity-secrets.json`, `owners/<digest>/identity-secrets.json` | `secrets` (`identity` namespace) |
| `a2a.yaml`, `owners/<digest>/a2a.yaml` | `stores.config` |
| `channel-secrets.json`, `owners/<digest>/channel-secrets.json` | `secrets` (`channels` namespace) |
| `.stageflow/channel-sends.json` | `stores.sends`, which also holds email submissions; mailbox progress is `stores.mailboxes` |
| `agent/` | The Cursor key is in `secrets` (`cursor` namespace); `auth.json` and `models.json` are above. MCP OAuth sign-ins are `stores.mcpGrants`; without it `agent/mcp-oauth-encrypted` is lost with the disk, and you sign in again. Any other file here is not covered |
| `agents/pi-sessions/` | None needed: a Host with `stores.agents` writes none |
| `agents/author-sessions/` | `stores.authorSessions`, else `stores.drafts` |
| `mcp/.mcp.json` | `stores.config` |
| `secrets/mcp-secrets.json` | `secrets` (`mcp` namespace) |
| `secrets/mcp-oauth.key` | Not used with `stores.mcpGrants`, whose key is in `secrets` (`mcp` namespace). Without it, the key goes with the sign-ins it encrypts: `PI_MCP_ADAPTER_OAUTH_FILE_KEY` keeps a key, not the sign-ins |
| `workspace/` | `stores.catalog` with `pipelineDefinitions`, `taskDefinitions`, `triggerDefinitions` and `evalDefinitions` set to `"store"`, as for project roots. Only definition files are kept |
| `artifacts/` | `blobs` (the bytes) and `stores.artifacts` (the index) |
| `workshop/builds/`, `workshop/autosave/` | `stores.drafts` |
| `workshop/sessions/` | `stores.drafts` |
| `guide/threads/` | `stores.drafts` |

Email trigger rules, which have no row above, are `stores.emailTriggers`.

## Container image user and volumes

The published image runs as **`10001:10001`** (`stageflow`). Named volumes are the default mount for the durable root. The process never recursively changes ownership of the data root on boot — if the volume is not writable by that uid/gid, startup fails with a message that includes the live uid and a `chown` hint.

## Version support

- **Patch versions** of Stageflow are interchangeable against the same database schema.
- **Minor versions** are upgrade-only: a newer binary may migrate the store forward; an older binary that cannot read the on-disk schema version refuses to open it.
- Rolling a **newer database** back to an older Stageflow binary means **restoring a backup**, not opening the newer file with the older image.
