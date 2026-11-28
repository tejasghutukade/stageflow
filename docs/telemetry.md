---
layout: default
title: Product telemetry
---

# Product telemetry

Stageflow can send **anonymous product telemetry** — coarse usage counts, not your prompts, YAML, file paths, names, model ids, artifact content, or secrets. Telemetry is **off by default**. Nothing leaves your machine until you opt in.

Only the **Host** process (`sf ui`, `sf mcp`, or a long-running Host you start another way) can emit telemetry events. The operator console and CLI **read and write consent** through the Host API or a local consent file; they do not send events. **`sf run` without a running Host sends nothing.**

Delivery uses an in-memory queue on the Host: batches flush every 60 seconds, when 20 events are queued, or on Host shutdown after active stages have drained. Each send is a single HTTP attempt with a 3-second timeout and at most 100 events; a larger queue goes out as successive batches, and the queue keeps at most 1000 events, dropping the oldest. Failures are dropped — nothing is buffered on disk and there is no retry. The shutdown flush is bounded by that same 3-second timeout and does not change the Host's exit code. Consent is checked when an event is enqueued and again before each batch is sent. Turning telemetry off clears the queue immediately, and events queued under an earlier consent decision are dropped.

The default destination is Stageflow's telemetry relay at `https://telemetry.stage-flow.dev/batch`, a small Cloudflare Worker whose source is in the repository under `infra/telemetry-relay/`. The relay drops any event or property that is not in the registry below, sets the client IP to discard, disables person profiles, adds the maintainers' PostHog project key from its own secret, and forwards to PostHog Cloud (EU). No PostHog key ships with Stageflow. The relay rate-limits by connecting IP address and does not store or log it, and PostHog sees the relay's address, not yours.

To send somewhere else, set `STAGEFLOW_TELEMETRY_ENDPOINT` to your own relay or to a PostHog batch URL. `STAGEFLOW_TELEMETRY_KEY` is included only together with that custom endpoint, when the endpoint needs a project key. A key on its own is not sent to the Stageflow relay.

## Consent and Install ID

Consent is stored in `$STAGEFLOW_HOME/telemetry.json` (mode 0600):

- **enabled** — whether telemetry may send (default `false`)
- **installId** — a random UUID created on first use, resettable from Settings without changing your on/off choice
- **promptedVersion** — which one-time console prompt you answered
- **decidedAt** — when you last chose on or off

Ways to manage consent:

| Where | What |
|-------|------|
| One-time prompt | Appears in the console when you have not decided and telemetry is not locked off |
| [Settings → Privacy & telemetry](console-settings.md) | Toggle, lock explanation, event allowlist, recent queued/sent events, reset Install ID |
| [`sf telemetry`](cli-reference.md#sf-telemetry) | `status`, `on`, and `off` against the same file (Host need not be running; no network traffic) |

There is **no MCP tool** for consent — use the console or `sf telemetry`.

When maintainers add a **new category** of data (a new event name), the console prompt version bumps and undecided installs are asked again. Adding a field to an existing event does **not** re-prompt. A choice made in Settings or with `sf telemetry` counts as answering the prompt, and only console answers are re-asked when the prompt version is bumped.

## Locks (environment)

Stageflow snapshots `DO_NOT_TRACK`, `STAGEFLOW_TELEMETRY`, and `CI` **before** startup overwrites `DO_NOT_TRACK` for third-party library opt-out. Consent and locks read only that snapshot, so your original `DO_NOT_TRACK` value is still honored for product telemetry.

| Condition | Effect |
|-----------|--------|
| `DO_NOT_TRACK=1` or `true` (in the snapshot) | Locked off |
| `STAGEFLOW_TELEMETRY=0` or `false` (in the snapshot) | Locked off |
| `CI=true` (in the snapshot) | Locked off unless `STAGEFLOW_TELEMETRY=1` |
| `STAGEFLOW_TELEMETRY=1` or `true` (in the snapshot) | Forces telemetry on (headless Docker and CI override) |

While locked, the API, CLI, and UI cannot change the stored preference. Settings shows which rule applied.

See [Environment variables — Product telemetry](environment-variables.md#product-telemetry) for `STAGEFLOW_TELEMETRY`, `STAGEFLOW_TELEMETRY_ENDPOINT`, and `STAGEFLOW_TELEMETRY_KEY`.

## What is never sent

- Prompts, system messages, operator answers, and model output
- Pipeline, stage, task, or agent YAML and catalog paths
- Repository paths, hostnames, emails, or account identifiers
- Model ids, artifact names, keys, or content
- Secrets, API keys, tokens, or connection credentials
- Page views, clicks, or browser-side analytics
- Runs started by triggers, schedules, email, A2A, or eval stage runners (origins outside `ui`, `cli`, and `mcp` are not reported)
- Agent turns for eval sessions, the operator agent, or the Guide

Third-party telemetry (OpenUI, promptfoo, and similar) stays blocked separately; see [Evals — privacy](evals.md) and [OpenUI telemetry](environment-variables.md#openui-telemetry).

## Self-hosted endpoint

Set `STAGEFLOW_TELEMETRY_ENDPOINT` to the batch capture URL of your own collector (PostHog-compatible JSON shape). Set `STAGEFLOW_TELEMETRY_KEY` to the project API key when that endpoint needs one. The key is sent only together with the custom endpoint; the Stageflow relay ignores a client key and adds its own. Telemetry still requires opt-in consent unless `STAGEFLOW_TELEMETRY=1` forces it on.

## Events {#events}

Every telemetry event and property is defined in `TELEMETRY_REGISTRY` (`src/telemetry/registry.ts`). The tables below must match that registry (enforced by tests).

### `host_started`

The Host process started. Emitted once when the Host boots.

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `version_major` | number | yes | Stageflow major version. |
| `version_minor` | number | yes | Stageflow minor version. |
| `version_patch` | number | yes | Stageflow patch version. |
| `os` | enum | yes | Operating system: `darwin`, `linux`, `win32`, `other`. |
| `install_type` | enum | yes | Install type: `npm`, `docker`, `ci`. |
| `node_major` | number | yes | Node.js major version. |

### `provider_connected`

A model provider was connected (provider kind only).

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `provider_kind` | enum | yes | Provider kind (`anthropic`, `openai`, `google`, `groq`, `mistral`, `deepseek`, `together`, `fireworks`, `perplexity`, `xai`, `cohere`, `openrouter`, `azure-openai`, `amazon-bedrock`, `cursor`, `github-copilot`, `cerebras`, `huggingface`, `ollama`, `other`). Model ids and account details are never included. |

### `run_finished`

A pipeline run finished. Only runs whose stored origin is `ui`, `cli`, or `mcp` are reported.

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `status` | enum | yes | `succeeded`, `failed`, `cancelled`. |
| `duration_bucket` | duration_bucket | yes | `lt_1s`, `1s_10s`, `10s_1m`, `1m_10m`, `10m_1h`, `gte_1h`. |
| `stage_count_bucket` | enum | yes | `1`, `2_5`, `6_20`, `gte_21`. |
| `origin` | enum | yes | Where the run started: `ui` (console or HTTP API), `cli` (CLI called the Host), `mcp`. |
| `error_code` | enum | no | Coarse public error code when the run failed (same bounded code lists used elsewhere in Stageflow; never free-form text). |

### `agent_turn_finished`

A project agent turn finished. Eval sessions, the operator agent, and the Guide are excluded.

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `status` | enum | yes | `succeeded`, `failed`, `cancelled`. |
| `error_code` | enum | no | Coarse public error code when the turn failed. |

### `eval_run_finished`

An eval run finished.

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `status` | enum | yes | `completed`, `failed`, `cancelled`, `budget_stopped`. |
| `error_code` | enum | no | Coarse public error code when the eval run failed. |

### `feature_used`

A product feature was used on this Host process (at most once per feature per process lifetime).

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `feature` | enum | yes | `hitl_gate`, `channel`, `browser`, `mcp`, `function`, `artifact`. |

### `heartbeat`

A signal that this install is still active. Emitted at Host start and every 24 hours of Host uptime while telemetry is enabled.

| Property | Type | Required | Description |
|----------|------|----------|-------------|

(No properties.)

## See also

- [CLI: `sf telemetry`](cli-reference.md#sf-telemetry)
- [Environment variables](environment-variables.md#product-telemetry)
- [Data directory](data-directory.md) — `$STAGEFLOW_HOME` layout