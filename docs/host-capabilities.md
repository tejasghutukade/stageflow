# Host capabilities

A Host reports which features it offers as a list of capabilities. A Host operator can switch some of them off with `STAGEFLOW_DISABLED_CAPABILITIES`. On a local install the variable is unset and everything stays on.

## The list

| Id | Covers | Can be switched off |
|----|--------|---------------------|
| `provider_setup` | Adding providers and keys: the console provider pages, `/api/providers/*` auth and detect routes, the credential source in `POST /api/settings`, `sf providers login`, `logout`, `source` and `detect` | yes |
| `agent_backend:claude` | Stages that run on `agent: claude` | yes |
| `model_provider:cursor` | Stages whose model is `cursor/...` | yes |
| `browser_sessions` | Stage `browser:` and saved logins (`/api/browser/profiles`) | yes; otherwise available when the Host has a browser host wired, else `not_configured` |
| `inbound_email` | Email accounts and email triggers (`/api/email/*`) | yes |
| `local_tool_servers` | MCP servers that start a local command (`stdio` transport) | yes |
| `stage_sandbox` | The per-attempt stage container sandbox | no; available when `STAGEFLOW_STAGE_CONTAINER_IMAGE` is set, otherwise `not_configured` |

Each entry is `{ id, available, reason? }`. `reason` is `disabled_by_host` when the operator switched the capability off and `not_configured` when the Host is not set up for it.

## Switching capabilities off

```bash
STAGEFLOW_DISABLED_CAPABILITIES=provider_setup,model_provider:cursor sf ui
```

The value is a comma-separated list of the ids marked "yes" above. An unknown id, or an id that cannot be switched off, stops the Host at start with `config_invalid`.

## Reading the list

- `GET /api/capabilities` returns `{ "capabilities": [ ... ] }`.
- `GET /api/host-info` includes the same list as `capabilities`.

The list and its errors carry ids and codes only, never secrets.

## What happens when a capability is off

| Where | Behaviour |
|-------|-----------|
| HTTP routes | `403 { "code": "capability_disabled", "capability": "<id>" }`. With `provider_setup` off, `GET /api/providers` and `GET /api/models` still list what the Host offers, read-only. |
| CLI | `sf providers login`, `logout`, `source` and `detect` exit 1 and print `capability_disabled` when `provider_setup` is off. |
| MCP | `probe_project_mcp` returns `capability_disabled` (an error result) for a `stdio` server when `local_tool_servers` is off. |
| Validation | A pipeline with a stage that needs a switched-off model family (`agent_backend:claude`, `model_provider:cursor`), sets `browser:` while `browser_sessions` is off, or lists a `stdio` MCP server while `local_tool_servers` is off fails with `stage.capability_unavailable`. `sf validate`, the console editor and run start all report it. |
| Browser | With `browser_sessions` off the Host wires no saved-login catalog: `/api/browser/profiles` answers `403 capability_disabled`, and a stage with `browser:` fails with `stage.capability_unavailable`. |
| Email | With `inbound_email` off the Host watches no mailbox and fires no email trigger. |
| Stored runs | A run that started before the capability was switched off fails its next stage attempt with `stage.capability_unavailable` instead of starting the stage. This covers new attempts, resuming a timed-out or interrupted stage, and answering a stage that waits for input. It also covers a stage that lists a `stdio` MCP server while `local_tool_servers` is off. |
| Agents | With `local_tool_servers` off, an Agent turn that lists a `stdio` MCP server fails instead of starting the server. |
| Console | The console reads the list once at load and calls no provider-setup route (`/api/providers/<id>/auth`, `/api/providers/detect`) before it has it. With `provider_setup` off, the provider pages and connect screen show "Model providers are set up by the Host." The model picker leaves out switched-off families. The rail and Overview show the providers as "Set up by the Host" instead of checking each one's sign-in, and the Start a run dialog counts the provider check as met ("Provider: set up by the Host") without calling the provider routes. Turn `provider_setup` off on a Host whose model access is injected: its models come from the embedder, not from providers connected in the console. |

## See also

- [Environment variables](environment-variables.md)
- [Providers](providers.md)
- [MCP error codes](mcp.md#error-codes)
- [YAML catalog](yaml-catalog.md)
