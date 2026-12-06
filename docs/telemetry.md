---
layout: default
title: Product telemetry
---

# Product telemetry

Stageflow can send the maintainers anonymous usage counts, so we can see how many installs are active, which features get used and where runs fail. It is **off until you turn it on**, it never sends your work, and you can check exactly what it sends.

## At a glance

| Question | Answer |
|----------|--------|
| Is it on? | **No, not by default.** Nothing is sent until you say yes in the console prompt, in Settings, or with `sf telemetry on`. |
| What is sent? | Counts and categories only: Stageflow and Node versions, operating system, install type, provider kind, whether runs, agent turns and eval runs succeeded, rough durations, which features were used, and a daily "still active" signal. The full list is under [Events](#events). |
| What is never sent? | Your prompts, model output, YAML, file paths, repository or project names, stage or pipeline names, model ids, artifact content, hostnames, emails, keys or any other secret. See [What is never sent](#what-is-never-sent). |
| Who sends it? | Only the Host (`sf ui`, `sf mcp`, or a Host the CLI starts). The browser console and plain CLI commands such as `sf run` send nothing. |
| How am I identified? | By a random Install ID created on your machine. It is not derived from your hostname, user name, email or paths, and you can reset it. |
| Where does it go? | To a small relay run by the maintainers (`telemetry.stage-flow.dev`), which checks every event again and forwards it to PostHog Cloud in the EU. The relay discards your IP address. |
| Who can see it? | The Stageflow maintainers, in aggregate. |
| Can I see what was sent? | Yes. Settings -> Privacy & telemetry lists every event that can be sent and the most recent events your Host queued or sent. |
| How do I turn it off? | See [Turn it off](#turn-it-off). Environment variables can lock it off so it cannot be turned on by accident. |

## Turn it off {#turn-it-off}

Any one of these keeps telemetry off:

- Answer **No thanks** in the console prompt. You are not asked again.
- Settings -> **Privacy & telemetry** -> switch it off.
- Run `sf telemetry off`. This works without a running Host.
- Set `DO_NOT_TRACK=1` or `STAGEFLOW_TELEMETRY=0` in the Host's environment. This **locks** telemetry off: the console, the API and the CLI cannot turn it on.
- In CI (`CI=true`), telemetry is locked off automatically unless you set `STAGEFLOW_TELEMETRY=1`.

Turning it off also throws away anything still waiting to be sent. Check the current state with `sf telemetry status`, which also names the variable behind a lock.

## What an event looks like

This is a complete `run_finished` event as the Host sends it to the relay. Every event has this shape; only the event name and its properties change.

```json
{
  "batch": [
    {
      "event": "run_finished",
      "distinct_id": "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
      "timestamp": "2026-11-28T12:00:00.000Z",
      "properties": {
        "status": "failed",
        "duration_bucket": "1m_10m",
        "stage_count_bucket": "2_5",
        "origin": "ui",
        "error_code": "CHANNEL_TIMEOUT",
        "$ip": null,
        "$process_person_profile": false
      }
    }
  ]
}
```

`distinct_id` is your Install ID. `$ip: null` and `$process_person_profile: false` tell PostHog not to store an IP address and not to build a person profile. Every property value comes from a fixed list or is a number, so there is no field where text from your work could end up.

## What is never sent {#what-is-never-sent}

- Prompts, system messages, operator answers, and model output
- Pipeline, stage, task, or agent YAML, names, and catalog paths
- Repository paths, hostnames, emails, or account identifiers
- Model ids, artifact names, keys, or content
- Secrets, API keys, tokens, or connection credentials
- Free-form error messages or stack traces (only codes from Stageflow's published error lists)
- Page views, clicks, or any browser-side analytics
- Runs started by triggers, schedules, email, A2A, or eval stage runners (only runs started from the console, the CLI through a Host, or MCP are counted)
- Agent turns for eval sessions, the operator agent, or the Guide

This is enforced in code, not only by convention: every event and property comes from one closed registry (`src/telemetry/registry.ts`), the Host rejects anything not in it, and the relay checks every event against the same registry again before forwarding.

Third-party telemetry from libraries Stageflow uses (OpenUI, promptfoo, and similar) is blocked separately and cannot be turned on; see [Evals — privacy](evals.md) and [OpenUI telemetry](environment-variables.md#openui-telemetry).

Background **release update checks** (npm registry, container registry, GitHub release notes) are separate from this opt-in telemetry: they send no Install ID or project data and add no telemetry events. See [Updates — network and privacy](updates.md#network-and-privacy).

## How it is delivered

Only the **Host** process sends events. The operator console and the CLI **read and write consent** through the Host API or the local consent file; they never send events. **`sf run` without a running Host sends nothing.**

The Host keeps events in memory and sends them every 60 seconds, when 20 are waiting, or when it shuts down (after running stages finish). Each send is one HTTP request with a 3-second timeout and at most 100 events. At most 1000 events wait in memory; the oldest are dropped first. A failed send is dropped, not retried, and nothing is written to disk. Telemetry never slows down or fails a run, changes an exit code, or shows you an error.

Consent is checked when an event is queued and again before each send. Turning telemetry off clears the queue at once, and events queued before you changed your choice are dropped, including when the change came from `sf telemetry` while the Host was running.

## The relay

The default destination is `https://telemetry.stage-flow.dev/batch`, a small Cloudflare Worker run by the maintainers. Its source is in this repository under `infra/telemetry-relay/`. For each request it:

- accepts only known events and drops anything else, and strips any property it does not know;
- sets the IP address to discard and turns off person profiles;
- rate-limits by connecting IP address, without storing or logging the address (Worker logging is off);
- adds the maintainers' PostHog project key from its own secret and forwards to PostHog Cloud (EU).

No PostHog key ships with Stageflow, and PostHog sees the relay's address, not yours.

## Consent and Install ID

Consent is stored in `$STAGEFLOW_HOME/telemetry.json` (mode 0600):

- **enabled**: whether telemetry may send (default `false`)
- **installId**: a random UUID created on first use, resettable from Settings without changing your on/off choice
- **promptedVersion**: which version of the console prompt you answered
- **decidedAt**: when you last chose on or off

Ways to manage consent:

| Where | What |
|-------|------|
| One-time prompt | Appears in the console when you have not decided and telemetry is not locked |
| [Settings → Privacy & telemetry](console-settings.md#privacy--telemetry) | Switch, lock explanation, the full list of events, recent queued and sent events, reset Install ID |
| [`sf telemetry`](cli-reference.md#sf-telemetry) | `status`, `on`, and `off` against the same file (no running Host needed; no network traffic) |

There is **no MCP tool** for consent, so an agent cannot change it.

The prompt asks again only when the maintainers add a **new kind** of data (a new event). Adding a field to an existing event does not ask again. A choice made in Settings or with `sf telemetry` counts as an answer; only answers given in the prompt are asked again after such a change, and the event list in Settings shows what was added.

## Locks (environment)

Stageflow reads `DO_NOT_TRACK`, `STAGEFLOW_TELEMETRY`, and `CI` **as you set them**, captured before startup sets `DO_NOT_TRACK=1` for third-party libraries. So your own `DO_NOT_TRACK` choice is honored, and a Host the CLI starts for you gets your original value too.

| Condition | Effect |
|-----------|--------|
| `DO_NOT_TRACK=1` or `true` | Locked off |
| `STAGEFLOW_TELEMETRY=0` or `false` | Locked off |
| `CI=true` | Locked off unless `STAGEFLOW_TELEMETRY=1` |
| `STAGEFLOW_TELEMETRY=1` or `true` | Forced on (for headless Docker or CI where you want it on without the console) |

While locked or forced on, the console, the API and the CLI cannot change the setting: `PUT /api/telemetry` answers `409 TELEMETRY_LOCKED`. While locked, `POST /api/telemetry/reset-id` answers the same. `sf telemetry` reads the environment of the shell it runs in, so a Host started with a different environment can report a different state. Settings shows that the setting is locked and whether an environment variable or CI caused it; `sf telemetry status` names the exact variable.

See [Environment variables — Product telemetry](environment-variables.md#product-telemetry) for `STAGEFLOW_TELEMETRY`, `STAGEFLOW_TELEMETRY_ENDPOINT`, and `STAGEFLOW_TELEMETRY_KEY`.

## Self-hosted endpoint

Set `STAGEFLOW_TELEMETRY_ENDPOINT` to your own relay or to a PostHog-compatible batch URL to keep telemetry inside your network. Set `STAGEFLOW_TELEMETRY_KEY` to the project API key when that endpoint needs one. The key is sent only together with a custom endpoint; the Stageflow relay ignores any key a client sends and uses its own. Telemetry still needs your opt-in unless `STAGEFLOW_TELEMETRY=1` forces it on.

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