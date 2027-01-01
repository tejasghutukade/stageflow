---
layout: default
title: Providers
---

# Providers

Stageflow runs stages on **Pi** (`@earendil-works/pi-coding-agent`). The Claude and Cursor backends are experimental. Model provider credentials are stored in a Stageflow-owned file.

Provider management is via `sf providers` and the console **Settings → Providers** page.

## Credential storage

Provider credentials live in the operator auth file:

`<credential-root>/agent/auth.json`

`STAGEFLOW_CREDENTIAL_HOME` sets that root to a directory. When it is unset, the root is the host user's `~/.stageflow`, and the file is `~/.stageflow/agent/auth.json`. `models.json` sits beside the auth file. The Cursor key file is `<credential-root>/agent/cursor-api-key`.

A job-local or Docker data directory is its own operator when `STAGEFLOW_CREDENTIAL_HOME` is set to that directory. The image, Compose, `scripts/docker-smoke.sh`, and the release and publish workflows already set the override. [`scripts/start-ui-local.sh`](../scripts/start-ui-local.sh) sets `STAGEFLOW_HOME` to the repo's `.stageflow-dev` and leaves the override unset, so that server shares the machine operator store.

When an existing login lives under a non-default data directory, set `STAGEFLOW_CREDENTIAL_HOME` to that directory.

**Cursor models** use the **`pi-cursor-sdk`** npm package shipped as a Stageflow dependency (`npm i stageflow` / `npm ci` in the repo). You can still install a copy under `$STAGEFLOW_HOME/agent/npm/` via `pi install npm:pi-cursor-sdk` if you override the default. Stage workers receive the auth path through `STAGEFLOW_AGENT_AUTH_PATH` (Host passes the operator auth file).

Check binding:

```bash
sf providers source get
sf providers detect
```

`detect` prints `authConfigured`, `credentialSource`, `provisional`, and `bindingSource`. Until you connect at least one provider (console **Connect** or `sf providers login`), `credentialSource` may be unset and binding is **provisional**.

Persist the store choice (always Stageflow-owned):

```bash
sf providers source set sf_owned
```

`source set` accepts only `sf_owned`. A legacy `pi_home` value in `settings.json` is rewritten to `sf_owned` on the next read (one notice on stderr). Stageflow no longer reads `~/.pi/agent/auth.json`. Reconnect with `sf providers login <provider>` (or the console **Connect**), or set `STAGEFLOW_PROVIDER_<NAME>_API_KEY`.

## Non-interactive Host boot credentials

At Host boot (`sf ui` / `sf mcp`), Stageflow configures providers from:

- `STAGEFLOW_PROVIDER_<ID>_API_KEY`
- `STAGEFLOW_PROVIDER_<ID>_API_KEY_FILE` (trims one trailing newline)

Do not set both. The Host re-reads these variables **at every boot** and writes the key into the auth file again, so a key supplied this way comes back after a restart even if you replaced it or disconnected the provider in the console; remove the variable to stop that. Unreadable files soft-fail by default (Host still starts). `STAGEFLOW_REQUIRE_PROVIDERS=id1,id2` makes missing providers fatal. OAuth remains interactive via `sf providers login … --type oauth`.

The run store and Host Pi agent directory live under the **global durable root** (`$STAGEFLOW_HOME`, default `~/.stageflow/`). Project settings (`<git-root>/.stageflow/settings.json`) are separate from global auth and are not the run store. See [Data directory](data-directory.md).

Provider API keys are **not** passed into stage process environments. Model auth continues via `authPath` (file binding). Claude backend refuses to start as root (`euid=0`) because the SDK requires `bypassPermissions`. See [migration-stage-environment.md](migration-stage-environment.md).

**Docker Compose:** set `STAGEFLOW_PROVIDER_OPENROUTER_API_KEY` / `STAGEFLOW_PROVIDER_ANTHROPIC_API_KEY` (or `_FILE`) in `.env` — bare `OPENROUTER_API_KEY` alone does not configure Host boot. See [Docker — Local try](docker.md#local-try-compose) and [`.env.example`](../.env.example).

**Health fields:** `GET /api/health` and MCP `list_catalog` with `kind: health` expose `boot_providers` (Host boot env snapshot) and `providers_live` (live summary + note). The legacy `providers` key matches `boot_providers`. Empty boot configured does **not** imply CLI is unconfigured — compare `stageflow_home` and use `list_catalog` with `kind: providers` / `sf providers status` for live auth. See [MCP tools](mcp.md#tools).

The console **Connect** flow (`#/connect`) mirrors CLI login for browser-based setup.

A Host can switch provider setup off with `STAGEFLOW_DISABLED_CAPABILITIES=provider_setup`. Then the auth and detect routes, the credential source in `POST /api/settings` and `sf providers login`, `logout`, `source` and `detect` answer `capability_disabled`, and the console shows "Model providers are set up by the Host." The provider and model lists stay readable. See [Host capabilities](host-capabilities.md).

## CLI commands

```bash
sf providers list
sf providers status [--provider <id>]
sf providers detect
sf providers source [get | set sf_owned]
sf providers login <providerId> [--type api_key|oauth] [--api-key-env <VAR>]
sf providers logout <providerId>
```

### `list`

Tab-separated: `id`, display name, supported auth types (`api_key`, `oauth`). **TypeSafe** (`typesafe`) is always listed with API-key login even when disconnected. Pi registers it as env-only for classifier models; Stageflow adds the console and `sf providers login typesafe` path that stores the key eval failure sorting uses.

### `status`

Per provider: `configured` or `disconnected`, plus `kind` and `source` when configured.

### `login`

- **API key:** interactive prompt or `--api-key-env VAR` (reads from environment)
- **OAuth:** browser/device flow via terminal interaction
- If a provider supports both methods, pass `--type api_key` or `--type oauth`

Raw `--api-key` on the command line is rejected.

Example for CI:

```bash
sf providers login anthropic --type api_key --api-key-env ANTHROPIC_API_KEY
```

### `logout`

Clears stored credentials for one provider id.

## Model resolution

`model` is the LLM/provider id passed to the active agent backend. It is resolved per stage as:

```text
stage.model ?? pipeline.model ?? stageflow.yaml model
```

If still unset after that chain, load/run fails with a clear error — Stageflow never invents a silent hardcoded model string. `agent` (Pi vs Claude SDK) is a separate field with its own hierarchy; see [Architecture](architecture.md) and [YAML catalog — Model defaults and precedence](yaml-catalog.md#model-defaults-and-precedence).

Stages may still set an explicit model:

```yaml
model: anthropic/claude-sonnet-4-5
```

Or omit it when a pipeline or manifest default fills the value. The provider must be configured before runs succeed. Validation does **not** check provider auth — that is checked at run time.

## Pi shell, not a separate runtime

Stageflow is a thin orchestration layer on Pi. You do **not** need Pi CLI `/login` as a hard prerequisite if you configure providers via `sf providers` or the console.

**Cursor API key:** set `CURSOR_API_KEY` on the Host before `sf ui` / `sf mcp` starts, or put the key in `<credential-root>/agent/cursor-api-key` (mode `0600`, no trailing newline). You can also use `CURSOR_API_KEY_FILE`. A key in `.zshrc` alone does not reach the Host if you start Stageflow from the IDE or another environment that never loads your shell profile.

## Models

One catalog supplies every model list and the default model: the stage, pipeline, Workshop, Settings and agent pickers, `GET /api/models` and MCP `list_catalog` with `kind: models`.

- **Connected providers only.** A provider appears once it has credentials (stored, or from `STAGEFLOW_PROVIDER_<ID>_API_KEY` at boot). Cursor models appear only when Cursor is connected.
- **Live, with a fallback.** The Host asks each connected provider for its current model list through Pi's model registry (OpenRouter's free models, for example), caches it for 30 seconds and in Pi's `models-store.json`, and falls back to Pi's built-in list when a provider is unreachable (that provider shows "built-in list"). `POST /api/models/refresh`, or the refresh button in a picker, forces Pi to refetch.
- **Ids are `provider/model`**, the form Pi resolves and stage, pipeline and agent files store.
- **Custom ids still work.** A picker accepts any `provider/model` you type. An id no connected provider lists is saved and runs as written; the picker and agent validation warn "not in connected providers". Hand-written YAML with such ids still loads.
- **Default model.** `stageflow.yaml` `model`, then the Settings Workshop model, then the catalog's pick: `openrouter/anthropic/claude-sonnet-5.5` when connected, else the first free model, else the first model, never a Cursor model while another exists. Hosts resolve it at boot.

`GET /api/models` returns `models` (catalog plus ids pipelines use), `providers` (grouped, with `source`, `free`, `contextWindow`, `nativeTools`), `default`, `fetchedAt` and `unlisted`.

## Console

**Settings → Providers** lists providers and their connection status. A connected provider has a **Provider actions** menu (the vertical dots):

- **Replace API key** (providers that take a key) opens the key field.
- **Sign in again** (providers that use OAuth) restarts sign-in.

On a Host that accepts a public hostname (`STAGEFLOW_ALLOWED_HOSTS`) or listens outside loopback (`STAGEFLOW_BIND`), Codex sign-in uses device code and skips the browser-or-device choice. If device code is not enabled, sign-in continues in the browser, and the paste field explains that a localhost error page is expected. A hosted sign-in for a provider that also accepts an API key says one can be added in Settings, Providers.
- **Disconnect** asks first ("Disconnect <provider>? Agents and evals that use it will stop working.") and removes the stored credential only after you confirm.

A provider whose key comes from `STAGEFLOW_PROVIDER_<ID>_API_KEY` is configured again at the next Host boot (see above).

**TypeSafe** appears in the provider list even when disconnected (Connect or API key). Stored keys use the `typesafe` entry in the operator `auth.json` and feed [failure sorting](evals.md#sort-failures). `STAGEFLOW_PROVIDER_TYPESAFE_API_KEY` at Host boot writes the same entry. `TYPESAFE_API_KEY` and `JEV_API_KEY` still work as env fallbacks and do not show as a connected provider until you store a key or set a boot env var.

**Connect** (`#/connect`) — guided provider setup from the rail footer link when disconnected.

## See also

- [CLI reference](cli-reference.md) — full `sf providers` usage
- [Quick start](quickstart.md) — first provider connection
- [CI / headless](ci.md) — `--api-key-env` in GitHub Actions
- [Operator console](operator-console.md) — Settings and Connect pages

## Provider errors

A stage whose model turn fails on the provider reports `provider error: <class>: <short text>` and, beside it, a structured `provider_error`:

| Field | Meaning |
|-------|---------|
| `class` | One of the classes below |
| `status` | HTTP status, when the provider answered with one |
| `code` | The provider's error code or type, else the first network cause code |
| `cause_codes` | Network error codes, such as `ECONNRESET` or `ENOTFOUND` |
| `request_id` | The provider's request id, for a support request |
| `provider`, `model` | What was called |
| `retries_used` | Retries made before giving up |
| `zero_usage` | The failed turn used no tokens |

For `google` and `google-vertex` models the failure is classified from the provider's error text only, so `status`, `code`, `cause_codes` and `request_id` are absent, and a dropped connection is not moved to a new one.

| Class | Cause | Retried |
|-------|-------|---------|
| `network_reset` | The connection was refused, reset or dropped before a response | yes |
| `network_timeout` | Connecting or waiting for the response timed out | yes |
| `dns` | The provider's host name did not resolve | no |
| `tls` | The TLS handshake or certificate failed | no |
| `auth` | 401 or 403 | no |
| `rate_limit` | 429 | yes |
| `model_not_found` | 404 | no |
| `quota_or_budget` | 402, or an exhausted quota or budget | no |
| `provider_5xx` | 5xx, or an overloaded provider | yes |
| `bad_request` | Any other 4xx | no |
| `stream_interrupted` | The response stream ended early | only when the turn used no tokens |
| `unknown` | None of the above | no |

The status, codes and request id come from the HTTP requests Stageflow can watch. A provider whose SDK makes its own requests is classified from its error text alone. The Claude backend does not report `provider_error`.

A retried error is tried again up to 3 times, after 2, 4 and 8 seconds. Retries inside one request by the provider SDK are off, so `retries_used` counts every retry. The request after a dropped connection is sent over a new connection. These values are not configurable.

No prompt, response body or header is stored, and secrets are redacted. What each place shows:

| Where | Shows |
|-------|-------|
| Console failure view and stage inspector, `sf runs show` | class, status, code, retries |
| `get_run` | `failed_provider_error` for the failed stage |
| Debug bundle | the whole `provider_error` of each failed attempt |

## Models added by hand

A model missing from the catalog can be matched to a similarly named one. Stageflow records that as a `model_remapped` stage event (`authored`, `resolved`) and shows it on the stage. To use the exact id, add the model to `$STAGEFLOW_HOME/agent/models.json` (in Docker, `/data/agent/models.json`):

```json
{
  "providers": {
    "openrouter": {
      "models": [{ "id": "tencent/hy4" }]
    }
  }
}
```

## OpenRouter routing

OpenRouter serves one model from several providers and load-balances between them, weighted by price. Providers differ in quantization and in how well they return tool calls, so the same model id can behave differently from one request to the next. Two things are worth knowing:

- **Stageflow asks OpenRouter to skip providers that cannot honour the request's tools** (`require_parameters`) on every stage and agent request that carries tools. Routing you set yourself wins.
- **OpenRouter's own Auto Exacto** reorders providers by tool-call reliability on tool requests for models it covers. Setting `order` or `sort` turns that off.

If a model returns its tool call as plain text, the stage fails with `provider error: the model wrote its tool call out as plain text…` instead of a generic missing-envelope error. Run again, choose another model, or pin the providers for that model in `$STAGEFLOW_HOME/agent/models.json`:

```json
{
  "providers": {
    "openrouter": {
      "modelOverrides": {
        "deepseek/deepseek-chat-v3.1": {
          "compat": { "openRouterRouting": { "order": ["SiliconFlow", "CoreWeave"], "allow_fallbacks": false } }
        }
      }
    }
  }
}
```

Pinning gives up fallback: if the pinned providers are down, requests fail. Provider routing is a Host setting, not part of pipeline YAML.

## OpenRouter output limit

OpenRouter reserves credit for the completion tokens a request allows. Pi fills that from the model's catalog `maxTokens`, and some OpenRouter models advertise hundreds of thousands of output tokens, so a low balance can answer `402` before the model writes anything. Stageflow therefore caps the session model's `maxTokens` at **32768** for OpenRouter (and for a custom provider whose `baseUrl` contains `openrouter.ai`). A lower catalog limit, or a lower `maxTokens` already applied from `models.json`, stays. Other providers are unchanged.

Raise or lower the cap with `STAGEFLOW_OPENROUTER_MAX_TOKENS` (a positive integer). `0` turns capping off and restores Pi's catalog limit. An invalid value stops the Host at boot.

To set a limit for one model, use Pi 0.99's override shape in `$STAGEFLOW_HOME/agent/models.json` (in Docker, `/data/agent/models.json`):

```json
{
  "providers": {
    "openrouter": {
      "modelOverrides": {
        "z-ai/glm-5.3-flash": { "maxTokens": 8192 }
      }
    }
  }
}
```

That override wins over the Host cap. A top-level `modelOverrides` keyed `openrouter/…` is not valid for Pi 0.99. Virtual OpenRouter routes that Pi resolves inside the agent loop (`~…-latest`) are not capped; set `modelOverrides` on the physical model if you use one.
