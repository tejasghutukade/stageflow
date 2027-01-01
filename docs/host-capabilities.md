# Host capabilities

A Host reports which features it offers as a list of capabilities. A Host operator can switch some of them off with `STAGEFLOW_DISABLED_CAPABILITIES`. On a local install the variable is unset and everything stays on.

## The list

| Id | Covers | Can be switched off |
|----|--------|---------------------|
| `provider_setup` | Adding providers and keys: the console provider pages, `/api/providers/*` auth and detect routes, the credential source in `POST /api/settings`, `sf providers login`, `logout`, `source` and `detect` | yes |
| `agent_backend:claude` | Stages that run on `agent: claude` | yes |
| `model_provider:cursor` | Stages whose model is `cursor/...` | yes |
| `browser_sessions` | Stage `browser:`, saved logins (`/api/browser/profiles`), the `live-view` routes and giving an agent the browser | yes; otherwise available when the Host has a browser host wired, else `not_configured` |
| `inbound_email` | Email accounts and email triggers (`/api/email/*`, and saving or firing an `email.message` trigger) | yes |
| `local_tool_servers` | MCP servers that start a local command (`stdio` transport), and URL entries that run a command or read the Host's environment | yes |
| `stage_sandbox` | The per-attempt stage container sandbox | no; available when `STAGEFLOW_STAGE_CONTAINER_IMAGE` is set, otherwise `not_configured` |
| `file_choice` | Users choosing the folder and file names of what they create, and the console showing file paths | no; off only when an embedding Host starts with `createHost({ fileChoice: false })` ([Embedding a Host](embedding-a-host.md#options)), then `disabled_by_host` |
| `host_settings` | Changing the Host's settings: `POST /api/settings` (slot count, Workshop model, credential source); `GET /api/settings` leaves out `maxConcurrent` | yes |
| `host_maintenance` | `/api/update*`, `/api/backup`, `/api/archive`, `/api/restore`, and the Host's figures in health ([below](#health)) | yes |
| `usage_data` | The product telemetry question and settings (`/api/telemetry*`) | yes |
| `skill_install` | `POST /api/skills/install` and `/api/skills/:name/doctor`, which run code on the Host | yes |
| `channel_connections` | Connections (`/api/connections*`, the four `*_connection` tools, `validate` with `kind: connection_recipient`), agent channels and agent webhooks | yes |
| `evals` | Evals and datasets (`/api/evals*`, `/api/datasets*`, `/api/eval-runs*`, `/api/eval-compare`, `/api/eval-engine`, every eval tool, `validate` with `kind: eval`) and an agent's groundedness eval | yes |
| `consumer_identity` | Consumer identity (`/api/identity*`) and the web chat admission routes (`admission`, `oidc/*`, `step-up` under `/api/public/chat/<slug>/`) | yes |
| `a2a` | A2A: `/api/a2a*`, `/a2a`, `/a2a-owners/*`, `/.well-known/agent-card.json`, publications | yes |
| `public_inbound` | What needs the Host to be reachable from outside: webhook triggers (`/api/triggers/<id>/webhook`), agent webhooks (`/api/agent-inbound/*`), public web chat (`/api/public/chat/*`) and saving those settings, including a Slack or Telegram connection's webhook secret (`inboundSecret`) | yes |
| `github_polling` | The GitHub pull request event source (`github.*` triggers) | yes |

Each entry is `{ id, available, reason? }`. `reason` is `disabled_by_host` when the operator switched the capability off and `not_configured` when the Host is not set up for it.

## Switching capabilities off

```bash
STAGEFLOW_DISABLED_CAPABILITIES=provider_setup,model_provider:cursor sf ui
```

The value is a comma-separated list of the ids marked "yes" above. An unknown id, or an id that cannot be switched off, stops the Host at start with `config_invalid`.

## Saved definitions

Switching a capability off deletes nothing. Connections, evals and datasets, identity settings, the A2A configuration, agents' `channel` and `web_chat` blocks and trigger files stay as they are, run nothing, and work again once the capability is back on.

- A saved webhook, GitHub or email trigger is still listed, with `adapter_status` `{ "state": "inactive", "capability": "<id>" }`. Firing it, enabling it, creating one and changing another trigger into one answer `capability_disabled`. Switching it off (`enabled: false`) is allowed.
- The Host does not poll GitHub, open an A2A endpoint, read a connection or open consumer identity for a capability that was off when it started. The one exception: before starting a stage worker it reads `connections.yaml` for the names of its `env:` variables, to keep them out of the worker's environment. It reads no secret. A file that does not load fails no stage, and then no name is removed.
- A GitHub trigger keeps its poll position, so the first poll after `github_polling` comes back picks up activity from the time it was off.
- `save_agent` and `/api/agents` refuse to newly give an agent a channel (`channel_connections`) or web chat (`public_inbound`). An agent that already has one can still be edited, and its `webChatUrl` is `null` while `public_inbound` is off.
- With `public_inbound` off, creating or updating a Slack or Telegram connection with a new `inboundSecret` answers `capability_disabled`. A saved one is kept.
- With `channel_connections` off, a preflight (`validate` with `preflight: true`, `sf doctor`, starting a published pipeline) reports each connection a stage uses as `capability_disabled` and checks none.
- With `evals` off, an agent's `evals.groundedness` is kept and scores nothing.
- With `evals` or `channel_connections` off, the Guide shows no eval or connection card.
- With `consumer_identity` off, whatever needs a verified person is refused, as on a Host with no identity set up.

## Reading the list

- `GET /api/capabilities` returns `{ "capabilities": [ ... ] }`.
- `GET /api/host-info` includes the same list as `capabilities`.

The list and its errors carry ids and codes only, never secrets.

## What happens when a capability is off

| Where | Behaviour |
|-------|-----------|
| HTTP routes | `403 { "code": "capability_disabled", "capability": "<id>" }`. With `provider_setup` off, `GET /api/providers` and `GET /api/models` still list what the Host offers, read-only. |
| CLI | `sf providers login`, `logout`, `source` and `detect` exit 1 and print `capability_disabled` when `provider_setup` is off. |
| MCP | `probe_project_mcp` returns `capability_disabled` (an error result) when `local_tool_servers` is off and the server needs it ([MCP entry rules](#mcp-entries-with-local_tool_servers-off)). |
| Validation | A pipeline with a stage that needs a switched-off model family (`agent_backend:claude`, `model_provider:cursor`), sets `browser:` while `browser_sessions` is off, lists `channels:` while `channel_connections` is off, or lists an MCP server that needs `local_tool_servers` while it is off fails with `stage.capability_unavailable`. `sf validate`, the console editor and run start all report it. |
| Browser | With `browser_sessions` off the Host wires no saved-login catalog: `/api/browser/profiles` answers `403 capability_disabled`, and a stage with `browser:` fails with `stage.capability_unavailable`. |
| Email | With `inbound_email` off the Host watches no mailbox and fires no email trigger. |
| Stored runs | A run that started before the capability was switched off fails its next stage attempt with `stage.capability_unavailable` instead of starting the stage. This covers new attempts, resuming a timed-out or interrupted stage, and answering a stage that waits for input. It also covers a stage that lists an MCP server that needs `local_tool_servers` while `local_tool_servers` is off. |
| Skill listing | With `local_tool_servers` off, listing and resolving skills loads no Pi extension, from the agent dir, the project or a Pi package. Skills are still listed. |
| Agents | With `local_tool_servers` off, an Agent turn that lists an MCP server that needs it fails instead of starting or calling the server. |
| Console | The console reads the list once at load and calls no provider-setup route (`/api/providers/<id>/auth`, `/api/providers/detect`) before it has it. With `provider_setup` off, Settings has no Providers entry, the connect screen shows "Model providers are set up by the Host.", there are no links to provider settings, and the model picker offers no setup. The model picker leaves out switched-off families. The rail and Overview show the providers as "Set up by the Host" instead of checking each one's sign-in, and the Start a run dialog counts the provider check as met ("Provider: set up by the Host") without calling the provider routes. Turn `provider_setup` off on a Host whose model access is injected: its models come from the embedder, not from providers connected in the console. What each other id hides is listed [below](#what-the-console-hides). |

There is no MCP tool for consumer identity or A2A. There is no MCP tool for the routes of `host_settings`, `host_maintenance`, `usage_data` or `skill_install`. `host_maintenance` also trims the MCP health tool (`list_catalog` with `kind: health`). With `browser_sessions` off, `save_agent` answers `capability_disabled` when it would give an agent the browser; an agent that already has it can still be edited.

## What the console hides

| Id | Hidden |
|----|--------|
| `host_settings` | Settings: General and Concurrency. Slot counts everywhere |
| `host_maintenance` | Updates, disk and store figures, the config path, Settings: Concurrency and slot counts |
| `usage_data` | The consent question and the Privacy section |
| `skill_install` | Install skill and the skill doctor |
| `channel_connections` | Connections and its Overview card, agent channels, stage channels |
| `evals` | Evals, datasets, eval sections and buttons, their command palette entries |
| `consumer_identity` | Identity |
| `a2a` | A2A |
| `public_inbound` | The signed webhook event source, web chat, webhook secret fields and hints |
| `github_polling` | The GitHub pull request event source |
| `inbound_email` | The email event source |
| `browser_sessions` (switched off by the operator) | Connections: saved browser logins. The agent Browser toggle, Watch browser and the live view |

## Health

`GET /api/health` and the MCP health tool list only the caller's own run ids in `activeRunIds`, whatever is switched off. With `host_maintenance` off they also leave out the disk and store figures, `stageflow_home`, `toolchain`, `egress`, `proxy`, `config`, `cache`, `container` and every slot figure, both at the top level and under `capacity`, which keeps only `global.activeRunIds`.

A refused start (`busy_capacity`, `busy_checkout`) follows the same rule: `activeRunIds` and `conflictingRunId` name only the caller's own runs, whatever is switched off. With `host_maintenance` off it also leaves out `activeCount` and `maxConcurrent`, in the fields and in the message. The figures of the caller's own quota (`busy_caller_quota`) stay.

## MCP entries with `local_tool_servers` off

The rules below apply to every owner, the Host owner included, and to every MCP entry: saved from the console or read from a project `.mcp.json`.

- An entry with `command` is refused.
- A URL entry is refused when it runs a command: a `requestHeadersCommand`, `headersHelper` or `socket` field, or a value starting with a single `!` in `url`, `headers`, `http_headers`, `bearerToken`, `oauth` or `caFile`.
- A URL entry is refused when one of those values reads the environment with `$env:NAME` or `{env:NAME}`, or when one of them, once filled, still asks for a command or a variable.
- `env`, `bearerTokenEnv`, `bearer_token_env_var` and `env_http_headers` are refused on save and import, and dropped at run time.
- At run time, fields that are not connection, sign-in or tool-selection settings are not passed on.
- `${NAME}` placeholders work. In `bearerToken`, `oauth` and `caFile` too, Stageflow fills them by the [same rules as `headers`](mcp-servers.md#who-fills-name), so none is left for the MCP adapter to read from the Host's environment. A name those rules do not provide fails with `unresolved_var`.

A refused save or import answers `403 capability_disabled`. Probe (Check), agents and stages fail with `capability_disabled`; `sf validate` and run start report `stage.capability_unavailable`.

## See also

- [Environment variables](environment-variables.md)
- [Providers](providers.md)
- [MCP error codes](mcp.md#error-codes)
- [YAML catalog](yaml-catalog.md)
