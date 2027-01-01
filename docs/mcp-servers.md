# MCP servers (Settings → Project MCP)

MCP servers give [agents](agents.md) and pipeline stages extra tools (a web fetcher, Linear, Notion, Playwright). You add them in the console; no `.mcp.json` file or container shell is needed. This page is about **servers your agents and stages use**. The MCP endpoint Stageflow itself exposes to harnesses is a different thing: see [MCP](mcp.md).

| Term | Meaning |
|------|---------|
| **Project MCP** | Servers an agent or stage can attach: the project `.mcp.json` plus servers saved from the console. Settings → Project MCP |
| **Stageflow MCP endpoint** | What `sf mcp` / `sf ui` serve at `/mcp` for harnesses. Settings → MCP. See [MCP](mcp.md) |
| **Check** | A real connect-and-list-tools probe of one server, run by the Host without starting a run |

## Quick start (works in Docker)

1. Open **Settings → Project MCP** and choose **Add server**, or **Paste JSON**.
2. Paste a config copied from the server's own docs, for example:

   ```json
   { "mcpServers": { "linear": { "url": "https://mcp.linear.app/mcp", "headers": { "Authorization": "Bearer lin_api_xxxxxxxx" } } } }
   ```

3. Save. The token is moved out of the config into the secret store and the saved entry shows `${LINEAR_TOKEN}` (see [Secrets](#secrets)).
4. Choose **Check**. A green result lists the server's tools.
5. Grant it: in an agent's editor, **Tools → MCP servers**, tick the server and the tools (`tools.mcp.linear: ["*"]` in YAML); in a pipeline, list it under the stage's `mcp:` ([Stage MCP](yaml-catalog.md#stage-mcp)).

Everything is written under `$STAGEFLOW_HOME` (`/data` in the container), so it survives restarts and image rebuilds. See [Docker — MCP servers in the container](docker.md#mcp-servers-in-the-container) and [Data directory](data-directory.md).

## Adding servers

Two shapes are accepted, one per server:

| Transport | Required | Optional |
|-----------|----------|----------|
| stdio | `command` | `args` (strings), `env` (name → string), `cwd` |
| http | `url` (`http://` or `https://`, or a `${VAR}` placeholder) | `httpTransport` (`"sse"` or `"streamable-http"`; streamable HTTP is the default), `headers` (name → string), `oauth` (`false`, or the sign-in settings: see [OAuth sign-in](#oauth-sign-in)) |

Both kinds also keep `includeTools`, `excludeTools` (lists of tool names), `approveTools` (a list, or `true`/`false`) and `exposeResources` (`true`/`false`): see [Tool permissions](#tool-permissions).

Exactly one of `command` and `url`. `env` is stdio-only, `headers` and `httpTransport` are http-only. Other tools' spellings are mapped for you: `serverUrl` / `httpUrl` become `url`, and `type` / `transport` of `sse`, `http`, `streamable-http` or `stdio` set the transport.

Paste JSON accepts a full `.mcp.json` (`{ "mcpServers": { … } }`), a bare map of `{ "name": { … } }`, or several servers at once. A single unnamed server (a bare `{ "command": … }`) is refused: wrap it so it has a name. Servers that fail validation are listed with their reason; the rest are still saved.

**Names:** 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. `stageflow` is reserved. A console server with the same name as a project `.mcp.json` server **wins**.

With the Host capability `local_tool_servers` switched off, `command` servers are refused, and so are URL servers that run a command or read the Host's environment, for every owner: see [MCP entries with `local_tool_servers` off](host-capabilities.md#mcp-entries-with-local_tool_servers-off).

**Never allowed:**

- A `url` pointing at a link-local or cloud-metadata address (for example `169.254.169.254`).
- A `${NAME}` placeholder that names a Stageflow control token (`STAGEFLOW_CONTROL_TOKEN*`, `STAGEFLOW_READ_TOKEN*`, `STAGEFLOW_PLATFORM_TOKEN` and `PI_MCP_ADAPTER_OAUTH_FILE_KEY`).
- A `${NAME}` placeholder that names a provider or cloud credential (a fixed list such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` and cloud keys; the full list is `PROVIDER_AND_CLOUD_NAMES` in `src/runtime/stageEnvironment.ts`). Use a different variable name, or list the exact name in `STAGEFLOW_MCP_ENV_ALLOW` (below).

To remove a server use **Remove**. A server defined in the project's `.mcp.json` cannot be removed from the console (409 `project_defined`); edit that file.

### Token servers

For a server that takes a token, choose **Token** and set the header name and the word before the token: `Authorization` and `Bearer` by default, or for example `X-Api-Key` with an empty scheme. The token is stored as a secret and the file keeps `${NAME}`. To put in a rotated token, edit the server and choose **Replace token**: the new value goes into the same secret.

## Secrets

Tokens never stay in the saved config. On save, Stageflow looks at `env`, `headers`, `args` and the `url` (query string and user info). A literal that looks like a secret (a key name containing token, secret, password, api key, auth, credential, bearer or private key; a known token prefix such as `ghp_`, `sk-`, `xoxb-`, `AKIA`; or a long mixed letters-and-digits string) is moved into `secrets/mcp-secrets.json` and replaced with `${NAME}`. A `Bearer ` / `Basic ` / `Token ` prefix stays in the config; only the token moves.

Naming: an `Authorization` header becomes `<SERVER>_TOKEN`; any other key becomes its upper-cased name (`API_KEY`), prefixed with the server name (`LINEAR_API_KEY`) if that name is taken by a different value. A name that is denied or a provider credential name is skipped for the prefixed form.

Values are write-only. The API, the console and logs show names and "set / not set", never values; error text and probe output are scrubbed of known values. Limits: names `[A-Za-z_][A-Za-z0-9_]*` up to 128 characters, values 1 byte to 16 KB. Set, replace or delete a secret by name in the Project MCP panel (a placeholder a server needs but nobody set shows as "needed").

Placeholders: `${NAME}` is required; `${NAME:-default}` falls back to `default` when no value is available.

### Which server a secret belongs to

A console secret is bound to the server it was saved for. Stageflow records the **origin** (scheme, host and port) of that server's `url`, and fills the secret only into console entries with that origin, in their own `url`, `headers`, `bearerToken` and `oauth`. A `command` server has no origin: its secret is bound to the server's name and fills that server's `command`, `args`, `env` and `cwd`. A server whose whole `url` is one secret (`${MCP_URL}`) is bound to its name, that secret's name and the origin of its value (kept as a digest).

- A project `.mcp.json` entry cannot use a console server's secret, whatever its URL.
- A console server on another origin cannot use it either. Two servers on different origins need two secret names.
- A refused placeholder fails as unresolved, naming the server and the placeholder, never the value.
- Saving a server with a URL on another origin clears the binding: enter the secret again (it shows as "needed"). A literal token pasted with the new URL counts as entering it.
- A secret placeholder may not make up part of a URL's host or port.
- A secret saved before 0.73.89, or set before its server was saved, is bound on first use to the console entries that name it, when they all have one origin. When they disagree it must be entered again. When no console entry names it, agents and Check do not use it.
- When servers on different origins name one secret (an earlier version reused one name for the same pasted token), paste the token into each server and save it: each then has its own secret where needed. Or remove or change all but one of them and enter the secret again.
- A server whose origin cannot be told (its host is a secret or an unset variable, or its whole `url` is not set) is given no secret. Saving it with another `url`, or without the placeholder, or removing it, means the secrets it named must be entered again.
- Removing a `command` server, or one whose whole `url` is a secret, clears its bindings: a new server of the same name needs the secret entered again. So does giving a URL secret a value on another origin, for the other secrets of that server.
- The record is kept as `secretOrigins` beside the server list in `mcp/.mcp.json` (or in the embedder's config store).

### Who fills `${NAME}`

| Caller | Console secret | Host environment | Notes |
|--------|:--------------:|:----------------:|-------|
| **Agent** (a session of an [agent](agents.md)) | into the server it belongs to | only names in `STAGEFLOW_MCP_ENV_ALLOW` | Same rule as Check, so a server that checks green resolves the same way in a session |
| **Check** (probe) | into the server it belongs to | only names in `STAGEFLOW_MCP_ENV_ALLOW` | |
| **Pipeline stage** | only names the stage lists in `secrets:`, into the server each belongs to | no (the stage's curated environment only) | A listed console secret fills MCP servers only and is **not** put in the stage environment |
| **`sf validate`** | placeholders checked, no value read | | A name declared in `secrets:` is accepted when a console secret of that name exists |
| **Workspace-sourced catalog** (repository-bound stage) | never | never | Such stages never see console servers or secrets |

Where a console secret may fill a placeholder, it **wins** over a Host environment variable of the same name.

A secret that belongs to no console server (none names it, and none has since it was last deleted) is a plain stage secret: a stage that lists it under `secrets:` can fill a project `.mcp.json` entry with it. Entering a removed server's secret again does not make it one; delete it first, then set it.

`STAGEFLOW_MCP_ENV_ALLOW` is a comma-separated list of exact variable names (`-e STAGEFLOW_MCP_ENV_ALLOW=NOTION_KEY,GITHUB_PAT`). It is the only way the Host's own environment reaches an agent's or probe's MCP servers. Control tokens can never be listed. It is also what lets a provider or cloud credential name be used as a placeholder.

## OAuth sign-in

For remote (`url`) servers that use OAuth, choose **Sign in** on the server. Stageflow starts the server's own flow and shows the authorize address; approve it in a browser. The redirect lands on `localhost`, which a remote or containerised Host cannot receive, so **copy the full address from the browser's address bar and paste it back** into the dialog. Status is `authenticated`, `expired`, `reconnect_needed` (**Reconnect needed**) or `not_authenticated`.

With a public return address set ([Return address and client id](#return-address-and-client-id)), the browser lands there instead.

### How Stageflow gets a client id

In the order of the MCP specification:

1. The entry's `oauth.clientId` and `oauth.clientSecret`: a client you registered with the provider.
2. The Host's client id metadata document, when the server says it takes one.
3. Dynamic registration.
4. Otherwise it asks you. **Sign in** shows the return address to register and takes the client id and secret; the API answers `400 client_required` with `returnAddress`. A server from `.mcp.json` takes them in its entry instead.

In the server's form, **Client id** and **Client secret** do the same ahead of time. The secret is stored as a secret. In a file:

```json
{ "mcpServers": { "crm": { "url": "https://mcp.example.com/mcp", "oauth": { "clientId": "abc123", "clientSecret": "${CRM_CLIENT_SECRET}" } } } }
```

A console server keeps these `oauth` settings: `clientId`, `clientSecret`, `scope`, `grantType`, `redirectUri`, `clientName`, `clientUri`, `logoUri`, `clientMetadataUrl`, `authServerMetadataUrl`, `skipIssuerMetadataValidation` and `authorizationParams`. The client secret of a console server is sent by the Host, so a stage does not list it under `secrets:`.

### Return address and client id

Two Host settings, both optional. With neither, sign-ins return to this computer's loopback address and the Host registers with each server.

| Environment | `createHost` | Use |
|-------------|--------------|-----|
| `STAGEFLOW_MCP_RETURN_ADDRESS` | `mcpSignIn.returnAddress` | The public address sign-ins return to, for a Host behind one. `https://`, or `http://` on loopback with a port |
| `STAGEFLOW_MCP_CLIENT_METADATA_URL` | `mcpSignIn.clientMetadataUrl` | A client id metadata document you publish, presented as the client id. `https://` with a path. Its `redirect_uris` must list the return address |

An entry's own `oauth.redirectUri` and `oauth.clientMetadataUrl` win. An invalid value stops the Host from starting.

The Host serves no page at the return address. Whatever receives the browser there passes the full address, with its `code`, `state` and `iss`, to `POST /api/project-mcp/:name/oauth/complete` as `input`, or a person pastes it into the sign-in dialog. The `state` is the one in the `authorizationUrl` that `.../oauth/start` returned, which says which sign-in it belongs to. A public return address is shared by every server, and so is a metadata document by the servers that are presented it; those servers must return `iss` ([below](#shared-client-id-or-return-address)).

A grant made before you changed the return address stays bound to the old registration: **Sign out**, then **Sign in**.

### Where the sign-in is looked up

In the order of the MCP authorization specification: the `resource_metadata` address the server's `401` names, then `/.well-known/oauth-protected-resource` with the server's path, then at the root; from the issuer, its OAuth and OpenID documents, with and without the issuer's path. With no resource metadata, the server's own origin is the issuer.

Stageflow registers itself under the name `Stageflow`, and only in a sign-in a person started: an agent, stage or Check never registers a client.

### Reconnect needed

When the authorization server refuses a refresh (`invalid_grant`, `invalid_client`, `unauthorized_client`), the status becomes `reconnect_needed`, and stages, agents, preflight and Check say so. Choose **Reconnect**. One grant is refreshed by one call at a time.

### Wider access

When a server answers `403 insufficient_scope`, the call fails without a retry and asks for a new sign-in. **Sign out**, then **Sign in**: the new sign-in asks for the scope the server named, beside what the old one had. The named scope is kept for that server URL only. It is dropped by a successful sign-in, by removing the server, by pasting back an `invalid_scope` answer, or after three sign-in attempts that did not finish.

### Shared client id or return address

A server whose entry sets a client id metadata document, one that is presented the Host's document, and one whose return address is not a loopback address share their identity with others. Its return address must then carry `iss`, which is matched with the issuer. A server that sends no `iss` can be used with a token in a header instead. Other servers keep the adapter's rule: `iss` is matched when sent, and required when the server says it sends it.

### Sign out

**Sign out** (and removing a console server) deletes the stored sign-in, then revokes it at the `revocation_endpoint` the server named when you signed in. An address named later is not used. When there is none (including a sign-in made before 0.73.94), or it does not confirm, the console says to remove Stageflow's access in your account at the provider. The entry's `oauth.clientSecret` is sent only while the entry still has the URL and `oauth.clientId` of that sign-in.


- Tokens are stored encrypted (AES-256-GCM) in `agent/mcp-oauth-encrypted`, keyed by `secrets/mcp-oauth.key` (generated on first use). `PI_MCP_ADAPTER_OAUTH_FILE_KEY` overrides the key. Back up the store and the key **together**.
- An embedded Host can keep sign-ins per owner in its own store instead of these files: [MCP sign-ins](embedding-a-host.md#mcp-sign-ins).
- A stage may use a signed-in console server. The Host calls that server with the stored grant. Three limits remain. A workspace catalog (a repository binding, or a checkout whose `.mcp.json` is workspace-sourced) does not receive the console sign-in. A Claude stage fails before the model with `oauth_backend_unsupported` when a signed-in server remains, or when a console server without an `Authorization` header carries another credential ([Credentials in tool results](#credentials-in-tool-results)). An eval calls a signed-in server only when that run records `allow_host_login` (`--allow-host-login` on `sf eval run`, or `allow_host_login: true` on `run_eval`, `try_eval_case`, and `POST /api/evals/:id/runs`). Stdio servers and HTTP servers with a resolved `Authorization` header still run when the flag is omitted. `allow_real_tools` is the separate consent for an agent eval to act on the project.

### Which servers the Host calls

For the local owner, a stage reaches a console HTTP server with no resolved `Authorization` header in one of two ways:

- **It signs in:** the Host calls it for the stage with the stored grant. A server with a stored sign-in counts. Otherwise the Host asks the server once, with the entry's headers and no token, and a `401` means it signs in; without a sign-in it ends `needs_auth`. If the server gives no answer (a network failure, a redirect off its origin, `403`, `408`, `429` or `5xx`), an entry with no headers of its own is taken for one that signs in.
- **It does not** (an open server, or one with its own header such as `X-API-Key`): the stage worker connects to it, like a server with an `Authorization` header. A [Claude stage](#credentials-in-tool-results) still refuses one with a credential.

The stage, the process that starts it and preflight apply the same rule. On the Host's calls to a signed-in server, the entry's own `headers` are sent to that server's origin only, never in place of `Authorization`, and not to the token endpoint.

An agent session and Check use a stored sign-in for a server with headers of its own too. The MCP client then sends those headers to the server's origin, which includes a token endpoint on that origin.

## Credentials in tool results

A server can echo what it was sent. Before a tool result of an MCP server reaches the model, the transcript, the log or a saved output file, these are replaced with `[redacted]` (values of 8 characters or more):

- the stored sign-in's access and refresh token, read again on each call;
- every header the entry declares, however its value was filled, except the content ones (`Accept`, `Accept-Language`, `Content-Type`, `User-Agent`) and [setting headers](#setting-headers);
- `env` values that look like secrets (the rule in [Secrets](#secrets)), other than paths and plain URLs;
- every console secret the entry is filled with, `bearerToken`, and secrets in the `url` and `args`;
- on a `url` server's connection, the `Authorization` token and credential headers as they were sent, so a value a `!command` produced is covered too (not for a server with `caFile`).

Ordinary `env` values such as `NODE_ENV=production` stay.

#### Setting headers

A header that only tells the server what to work on is left in results, so that a later call can use it. Its name is, or ends after a `-` with, `Team`, `Project`, `Workspace`, `Org`, `Organization`, `Region`, `Toolsets`, `Tools`, `Version` or `Readonly` (each optionally followed by `-Id` or `-Name`), or `Base-Url`; for example `X-Project-Id`, `X-MCP-Toolsets` or `Notion-Version`. It is still treated as a credential when its name looks like a secret (the rule in [Secrets](#secrets)), its value starts like a token or with `Bearer`, `Basic` or `Token`, its value is a URL with `@` or `?`, or it is filled with a console secret. Do not put a credential under one of these names.

On a `url` server's connection, what a request carried (its headers, its `Authorization` token and secrets in the `url`) is also removed from the text the server's responses hold for people: tool, prompt and resource descriptions and titles, server instructions, error messages, and the whole body of a response that is not `2xx`. Protocol data (names, schema keys, protocol versions, URIs, event addresses) is never changed, so a credential a server repeats there stays. A successful response that is not an MCP message, or not JSON or an event stream, is left as sent. An entry's headers do not follow a redirect to another origin. Not covered: a server with `caFile` (the response and redirect handling, not the result rules above), the tool descriptions of a `command` server in a transcript or the tool cache (Check's answer is stripped), and the value a `!command` in a `command` server's `env` produces, which is not removed from its tool results.

This covers agents and Pi stages. **Claude stages do not redact MCP tool results:** what a server echoes there, including a header or token it was sent, reaches the model, the transcript and the log as sent. One case is refused: for the local owner, a console `url` server with no `Authorization` header that carries a credential (a header other than the content and setting ones above, `auth` or `bearerToken`, or a secret in the `url`) fails a Claude stage with `oauth_backend_unsupported`, as a signed-in server does. Use the Pi backend for it. Other servers run, project and workspace ones with credentials included.

## Tool permissions

A server's tool names, descriptions and input schemas are text the server wrote, and they reach the model. Stageflow keeps what was approved, and each tool is set to one of:

| Setting | Agent | Pipeline stage |
|---------|-------|----------------|
| **Allow** | Runs (the agent's `approvals.ask_first` still applies) | Runs |
| **Ask** | A person approves each call, including a repeat of one already approved | Does not run; the call returns an error that says why |
| **Off** | Not given to the model | Not given to the model |

Set them in **Settings → Project MCP → Tools**, or with `PUT /api/project-mcp/:name/tools` (needs the `manage` scope).

**What is approved.** For each tool a digest of its name, description, input schema and annotations. A tool the server adds, or one whose digest changes, is **Off** until someone sets it again; the list shows it as needing approval. A change the server announces during a session applies from the next call, and so does one found when a server reconnects inside a call, which is checked again before it is sent. The first call after a change may still show the model the approved text, and is refused. A setting you change applies to an open agent session from its next call; a tool that was Off when the session opened is offered from the next session.

**Where the starting setting comes from.**

- A server you **add** from the console or API starts with every tool it first lists on **Ask**, and offers no resources (`exposeResources: false`). A pipeline stage gets nothing from it until you allow its tools.
- A server that was already configured, and every project `.mcp.json` server, has what it lists the first time after this version approved as **Allow**. Everything later is compared with that. A project entry is told apart by its name and its URL, or its command and arguments, as `.mcp.json` writes them: the value of a `${VAR}` is not part of it. Neither are these, so changing one keeps the record: a credential (a recognised token, the value of a `key`, `token`, `secret`, `password`, `--auth` or `--pat` flag, setting, header or query parameter, and a URL's user and password), and a package or image version (`pkg@1.2.3`, `pkg==1.2`, `org/image:tag`). Changing the name, the URL or the command, or any other argument, starts a new record, approved as Allow at its first listing.

**Resources** are tools named `read_<resource>` and follow the same rules. Their digest covers the name, description and URI. Set `"exposeResources": true` on an entry to offer them; those of a server added this way then wait for approval.

**Server entry rules.** `includeTools`, `excludeTools` and `approveTools` (`true`, or a list) on an entry still apply. They only restrict: a tool they hide or hold cannot be loosened by its setting, and the list says so. Saving a console server keeps them, unless the new config names them. In an agent session `approveTools` now asks a person, where it used to refuse.

**Call limit.** One stage attempt, or one agent turn, may make 100 MCP calls (`STAGEFLOW_MCP_CALL_LIMIT`, a positive integer). Further calls are refused.

**Sampling is off.** A server cannot ask the Host to call a model.

The records are kept with the console's server list (`mcp/.mcp.json`, or `stores.config`), per owner. Removing a console server removes its record.

**Not covered:** [Claude stages](#credentials-in-tool-results) and `cursor/...` models connect to servers themselves, so these settings, the digests and the call limit do not apply to them. There a tool set to Ask or Off still runs, and a tool added after approval is callable.

## Using servers

### From an agent

In the agent editor pick the server and the tools; in YAML:

```yaml
tools:
  mcp:
    linear: ["*"]            # every tool of the server
    notion: [search, fetch]  # only these
```

A tool is granted as `<server>.<tool>` (for example `notion.search`), which is also the name to use in `approvals.ask_first`. A session connects its granted servers when it opens, in an isolated process per agent runtime, and fails if one does not connect within 30 seconds. A warning (`agent.mcp_server_unknown`) appears in the editor when a granted server is in neither the project `.mcp.json` nor the console list. Idle runtimes are released after 30 minutes (`STAGEFLOW_AGENT_SESSION_IDLE_MINUTES`; `0` keeps them). See [Agents](agents.md).

### From a pipeline stage

```yaml
# stageflow.yaml, on the stage entry
mcp: [linear]
secrets: [LINEAR_TOKEN]   # a console secret, or a registered Host secret
```

- `mcp:` is an allowlist of server names. Console servers merge in over the project `.mcp.json`; **a project `.mcp.json` is no longer required** when the listed servers exist in the console. If neither source defines a listed name, `sf validate` fails with `Unknown MCP server`.
- `secrets: [NAME]` may now name a console secret. It fills `${NAME}` in the stage's MCP servers and is never exported to the stage's environment (a warning says so; `as: env` has no effect for it).
- **Repository-bound stages** read `.mcp.json` from the checked-out repository, which is untrusted workspace content: they never see console servers or console secrets, and the workspace-config trust rules apply ([yaml-catalog — Stage MCP](yaml-catalog.md#stage-mcp)).
- A console server that signs in (see [Which servers the Host calls](#which-servers-the-host-calls)) is available to a stage, with the limits in [OAuth sign-in](#oauth-sign-in): workspace catalogs, Claude (`oauth_backend_unsupported`), and the eval confirm `allow_host_login`.

## Security policy in one place

| Rule | Where enforced |
|------|----------------|
| Tokens extracted from configs into a `0600` store; configs hold `${NAME}` only | save |
| Secret values write-only; masked on read; scrubbed from errors and probe output | API, probe |
| A console secret fills only the server it was saved for ([origin](#which-server-a-secret-belongs-to)) | stage, agent, probe |
| No link-local / metadata URLs | save, probe, OAuth, resolve |
| No control-token or (unless allow-listed) provider/cloud credential placeholders | save |
| Host env reaches MCP only through `STAGEFLOW_MCP_ENV_ALLOW` | agent, probe |
| Stages see only the secrets they declare | stage |
| Repository-bound stages never see console servers or secrets | stage |
| A corrupt state file is never read as empty or overwritten | every read and write (409 `host_state_corrupt`) |
| Files are atomic (tmp + rename), mode `0600`, directory `0700` | writes |

Secrets are plaintext at rest at the same trust level as `channel-secrets.json`; protect the data volume.

## Routes

All routes take the same control token as the rest of `/api`. Names in paths are URL-encoded; malformed encoding is 400 `invalid_name`. A corrupt host-state file is 409 `host_state_corrupt` on every route.

| Method and path | Purpose | Statuses |
|-----------------|---------|----------|
| `GET /api/project-mcp` | List servers: `{ status: ok \| missing_catalog \| invalid_config, servers: [{ name, transport: stdio \| http, origin: project \| console, needsApproval? }] }`, plus `signInReturnAddress` when the Host has a return address set | 200 |
| `POST /api/project-mcp/import` | Paste JSON: body `{ json }` (or the map itself). Returns `{ added, secretsStored, errors: [{ name, error }] }` | 200; 400 `invalid_body`, `invalid_server`, `reserved_name` |
| `GET /api/project-mcp/:name` | Read one console server, secrets masked (`••••`) | 200; 404 `not_found` (project-defined servers cannot be read back) |
| `PUT /api/project-mcp/:name` | Create or replace: body `{ config, tokenHeader? }`, where `tokenHeader` names a header whose value is a token and is stored as a secret. Returns `{ name, secretsStored }` | 200; 400 `invalid_body`, `invalid_server`, `reserved_name`, `invalid_secret` |
| `DELETE /api/project-mcp/:name` | Remove a console server: `{ name, message? }`; `message` says what to remove at the provider | 200; 404 `not_found`; 409 `project_defined` |
| `GET /api/project-mcp/:name/tools` | `{ name, tools, cachedAt? }`, or `tools: null` when the server has not listed anything. Each tool: `name` (the name to grant), `description`, and once listed `tool` (the server's own name), `state` (`allow`, `ask`, `off`), `needsApproval` (`new` or `changed`) and `heldByConfig` | 200 |
| `PUT /api/project-mcp/:name/tools` | Body `{ tools: { "<tool>": "allow" \| "ask" \| "off" } }`. Approves each named tool as last listed and returns the list | 200; 400 `invalid_body`, `tool_not_listed`; 404 `not_found` |
| `POST /api/project-mcp/:name/probe` | Check: `{ name, status, error?, tools? }` where status is `connected`, `needs_auth`, `connect_failed`, `unresolved_var`, `invalid_config`, `missing_catalog` or `cancelled`. Times out after 30 s; aborts if the request is dropped | 200 |
| `GET /api/mcp-secrets` | `{ secrets: [{ name, usedBy }], needed: [{ name, usedBy, set }] }`; `set` is true for a stored secret (not one waiting to be entered again) or a present allow-listed Host variable. Never values | 200 |
| `PUT /api/mcp-secrets/:name` | Body `{ value }` (string) | 200; 400 `invalid_secret`, `invalid_body` |
| `DELETE /api/mcp-secrets/:name` | Remove a secret | 200; 404 `not_found` |
| `GET /api/project-mcp/:name/oauth` | `{ name, status }` | 200; 400 `not_http`, `invalid_server`; 404 `not_found` |
| `DELETE /api/project-mcp/:name/oauth` | Sign out: `{ name, status, revocation, message? }`, where `revocation` is `revoked`, `unsupported`, `failed` or `none` | 200; as above |
| `POST /api/project-mcp/:name/oauth/start` | `{ name, … }` with the address to open | 200; 400 `not_http`, `blocked_url`, `flow_failed`, `client_required` (with `returnAddress`); 404; 409; 500 `store_unavailable` |
| `POST /api/project-mcp/:name/oauth/complete` | Body `{ input }`: the full redirected address | 200; 400 `invalid_body`, `invalid_input`, `flow_failed`; 404; 409; 500 |

OAuth error codes map to HTTP as: `not_found` 404, `not_http` / `flow_failed` / `invalid_input` / `blocked_url` / `client_required` 400, `host_state_corrupt` 409, `store_unavailable` 500, `secret_store_unavailable` 503, `config_store_unavailable` 503, `config_conflict` 409, `local_owner_only` 403.

## Troubleshooting

| You see | Cause and fix |
|---------|---------------|
| Check says `unresolved_var` | A `${NAME}` has no value for an agent/probe. Set the secret in the panel, or list a Host variable in `STAGEFLOW_MCP_ENV_ALLOW` |
| `unresolved_var` says the console secret "is not filled into this entry" | It [belongs to another server](#which-server-a-secret-belongs-to), or its server's URL moved. Enter it again for this server, or use another secret name |
| Check says `needs_auth` | The server wants OAuth. Use **Sign in** |
| **Sign in** asks for a client id | The server does not register clients by itself. Register an app at the provider with the return address shown, then enter its client id and secret ([How Stageflow gets a client id](#how-stageflow-gets-a-client-id)) |
| **Reconnect needed** | The authorization server no longer honours the stored sign-in. Use **Reconnect** |
| A stage says `needs_auth` for a server with a token | The server refused it (`401`), or gave no answer and its entry has no header: check the token and that the Host can reach the server |
| Check says `connect_failed` | Server unreachable or command failed. For stdio the `command` must exist **inside the container** |
| Save fails: "provider or cloud credential name" | Rename the variable, or allow-list it |
| Save fails: "link-local or cloud-metadata address" | Blocked on purpose; use a normal host name |
| Works in an agent, fails in a stage | The stage must list the server under `mcp:` and each console secret it needs under `secrets:`. A signed-in console server needs a Host grant; a workspace catalog does not receive one; Claude fails with `oauth_backend_unsupported`; an eval needs `allow_host_login` on that run. Repository-bound stages never see console servers |
| `sf validate`: `stage.unknown_secret` | The name is neither a console secret nor a registered Host secret ([Stage secrets](yaml-catalog.md#stage-secrets)) |
| 409 `host_state_corrupt` | `mcp/.mcp.json`, `secrets/mcp-secrets.json` or the OAuth store is unreadable or the wrong shape. Fix or remove the named file; nothing was changed |
| 503 `secret_store_unavailable` | The Host keeps its secrets in the embedder's own store (`createHost({ secrets })`), and that store could not be read. Nothing was changed; try again |
| 403 `host_owner_only` | On a Host serving several owners, only the Host owner may use a server that runs a command on the Host or reads its environment. Use a URL server with its own headers ([MCP servers of several owners](embedding-a-host.md#mcp-servers-of-several-owners)) |
| 400 `unsupported_auth` | On a Host serving several owners, another owner than the Host owner saved `bearerToken`, `auth` or `oauth`. Send the token in an `Authorization` header |
| 403 `local_owner_only` | On a Host serving several owners, only the local owner signs in to a server, unless the Host was given `stores.mcpGrants`. Send a token in an `Authorization` header ([MCP servers of several owners](embedding-a-host.md#mcp-servers-of-several-owners)) |
| 409 `config_conflict`, 503 `config_store_unavailable` | The Host keeps console servers in the embedder's store (`createHost({ stores: { config } })`), which changed during the save or could not be reached. Nothing was changed; try again |
| Server was saved but an agent warns `agent.mcp_server_unknown` | The name in the agent's `tools.mcp` differs from the saved name (names are case-sensitive) |
