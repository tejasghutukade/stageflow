# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.73.99] - 2027-01-01

### Fixed
- On a Host that turns `public_inbound` off, a new agent can be saved from the console, the API and MCP again. Since new agents start with web chat on, the Host refused each one with `capability_disabled`; there they now start with web chat off. Asking to turn web chat on is still refused, and saved agents that have it on stay editable.

## [0.73.98] - 2027-01-01

### Changed
- On a managed Host whose `hostProfile` gives `links.signIn`, a request refused with `401` shows **You're signed out** with one **Sign in** button in place of the control-token prompt. The button opens that address with `return_to` set to the page the person was on. Requests that used to ignore a `401` or only show it inline, such as live view, Workshop chat and autosave, and **Start run**, now lead there too (or to the token prompt on other Hosts). A `401` for a repository's git credentials (`repository_auth_failed`) no longer asks anyone to sign in or for a control token. See [Signed out](docs/embedding-a-host.md#signed-out). ([#404](https://github.com/tejasghutukade/stageflow/issues/404))

## [0.73.97] - 2027-01-01

### Added
- Host settings for MCP sign-in: a public return address (`createHost({ mcpSignIn: { returnAddress } })` or `STAGEFLOW_MCP_RETURN_ADDRESS`) and a client id metadata document (`mcpSignIn.clientMetadataUrl` or `STAGEFLOW_MCP_CLIENT_METADATA_URL`). A server must return `iss` in the sign-in callback when the return address is not a loopback one, or when it was presented the metadata document; a server that takes no document and registers by itself is not asked for one on that account. With neither setting, sign-ins are as before. See [Return address and client id](docs/mcp-servers.md#return-address-and-client-id). ([#399](https://github.com/tejasghutukade/stageflow/issues/399))
- A typed client id and secret: **Client id** and **Client secret** in the server form, and **Sign in** asks for them when the server does not register clients by itself (`400 client_required` with `returnAddress`, in place of `flow_failed`). For a server from `.mcp.json`, which the console cannot save, it says to set them in the entry. With a return address set, `GET /api/project-mcp` reports it as `signInReturnAddress`. ([#399](https://github.com/tejasghutukade/stageflow/issues/399))
- A token server's header name and scheme can be set in the console, and **Replace token** writes a rotated token into the same secret. `PUT /api/project-mcp/:name` takes `tokenHeader`, a header whose value is stored as a secret whatever it looks like. The console takes a scheme of one word (letters, digits, `-` or `_`), and reopens a token saved with no scheme under any header as **Token** when its secret is named for that header. ([#399](https://github.com/tejasghutukade/stageflow/issues/399))

### Changed
- `PUT /api/project-mcp/:name` and **Paste JSON** keep `oauth`, which they used to drop (the tool rules are kept since 0.73.96). **Behaviour change:** a server saved from now on uses it. A malformed one, or a client secret with no client id, is refused. A literal `oauth.clientSecret` is moved to the secret store and masked on read. A literal `Authorization` value with a scheme other than `Bearer`, `Basic` or `Token` (say `Key abc`) now keeps the scheme in the entry and stores only the token, so replacing it keeps the scheme. Servers already saved are unchanged. ([#399](https://github.com/tejasghutukade/stageflow/issues/399))
- A console secret named in a console server's `oauth` is now filled for the Host's own sign-in calls, by the same origin rule as headers, with no `secrets:` entry on a stage; the client secret is not given to the stage worker. ([#399](https://github.com/tejasghutukade/stageflow/issues/399))
- With `stores.mcpGrants`, an owner other than the Host owner may set `oauth.clientId`, `oauth.clientSecret` and `oauth.scope`; these were refused with `unsupported_auth`. ([#399](https://github.com/tejasghutukade/stageflow/issues/399))
- The console's **Bearer token** option is now **Token**.

## [0.73.96] - 2027-01-01

### Security
- Each MCP tool is **Allow**, **Ask** or **Off**, and Stageflow keeps a digest of what was approved (name, description, input schema, annotations). A tool a server adds or changes afterwards is Off until it is set again. Settings → Project MCP → Tools, and `GET`/`PUT /api/project-mcp/:name/tools`. **Upgrade note:** a server already configured keeps its tools: what it lists the first time after upgrading is approved. Claude stages and `cursor/...` models are not covered: there an Ask or Off tool still runs, and one added later is callable. A setting changed, or a server change found on reconnect, applies to an open session from its next call. A project `.mcp.json` entry keeps its record when a `${VAR}` value, a recognised credential or a package or image version in it changes. See [Tool permissions](docs/mcp-servers.md#tool-permissions). ([#400](https://github.com/tejasghutukade/stageflow/issues/400))
- MCP sampling is switched off explicitly: a server cannot ask the Host to call a model.

### Changed
- **Behaviour change:** a server newly added from the console or API starts with every tool on **Ask** and `exposeResources: false`. A pipeline stage cannot run its tools until they are allowed.
- **Behaviour change:** one Pi stage attempt, or one agent turn, may make 100 MCP calls; later calls are refused. `STAGEFLOW_MCP_CALL_LIMIT` changes the limit.
- **Behaviour change:** in an agent session a tool held by an entry's `approveTools` is now put to a person, as `approvals.ask_first` is. It used to be refused. Stages still refuse it.
- **Behaviour change:** an approved call no longer covers another tool with the same arguments, for `approvals.ask_first` tools as for MCP tools; each is put to a person. An MCP tool on **Ask** is put to a person on every call, repeats included. An `ask_first` tool repeated with the same arguments in a session still runs on the earlier approval, except that a call approved before upgrading is asked about once more.
- A tool hidden by an entry's `includeTools` or `excludeTools` is filtered by Stageflow instead of by the MCP adapter, so a server's cached tool list is read again once after upgrading.
- `PUT /api/project-mcp/:name` and import keep `includeTools`, `excludeTools`, `approveTools` and `exposeResources`; they used to drop them. A save that does not name them keeps the saved ones, and one that names an invalid value is `invalid_server`.
- The console server list (`mcp/.mcp.json`, or `stores.config`) now also holds the tool records (`toolPins`), and is written when a server first lists its tools, project servers included.
- Every session with MCP servers now reads the console server list, so a corrupt one also fails a repository-bound stage.
- `GET /api/project-mcp/:name/tools` gives each tool's setting, and `GET /api/project-mcp` counts tools needing approval (`needsApproval`).

## [0.73.95] - 2027-01-01

### Added
- `createHost({ stores: { mcpGrants } })` keeps MCP sign-ins and pending sign-ins in your own store, per owner and server name, so every owner of a Host signs in to its own servers and a Host on a replaced disk keeps them. The Host encrypts each record with a key it keeps in `secrets`, which is required with it. `McpGrantStore` and `MemoryMcpGrantStore` are in `stageflow/kernel`, `defineMcpGrantStoreConformance` in `stageflow/conformance`. Without it nothing changes. See [MCP sign-ins](docs/embedding-a-host.md#mcp-sign-ins). ([#397](https://github.com/tejasghutukade/stageflow/issues/397))

### Changed
- `mcp` secrets named `STAGEFLOW_MCP_GRANT_KEY_*` are reserved: they are not listed, set, deleted or filled into an entry through the console, and no stage can declare one. ([#397](https://github.com/tejasghutukade/stageflow/issues/397))

### Fixed
- The console's **Sign out** keeps the wider access a server asked for, so the next sign-in requests it.

## [0.73.94] - 2027-01-01

### Security
- Signing out of an MCP server, or removing a console server, revokes the sign-in at the revocation endpoint recorded at sign-in, after deleting it here. A sign-in made before this version has none recorded. Without one, or without a confirmation, the console and the route (`revocation`, `message`) say to remove access at the provider. The entry's `oauth.clientSecret` is sent only while the entry still has the URL and `oauth.clientId` of that sign-in. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))
- An MCP server whose entry sets `oauth.clientMetadataUrl`, or a non-loopback `oauth.redirectUri`, must return `iss` in the sign-in callback. **Upgrade note:** such a server that sends no `iss` can no longer be signed in to; use a token in a header. Servers with neither setting are unchanged. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))

### Added
- Status `reconnect_needed` (**Reconnect needed**, with a **Reconnect** button) when the authorization server refuses a refresh. `GET /api/project-mcp`, the OAuth status route, preflight, Check, and stage and agent calls report it. See [MCP servers](docs/mcp-servers.md#reconnect-needed). ([#396](https://github.com/tejasghutukade/stageflow/issues/396))

### Fixed
- MCP sign-in no longer ends `not_authenticated` for a server with resource metadata only at the root, an issuer with a path, or no resource metadata. A refresh now also asks the server once, without a token, where its resource metadata is. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))
- A stage refreshes a pre-registered client (`oauth.clientId`) with that id and secret; it used to register a new client. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))
- Only a sign-in a person started registers an OAuth client. Agents, stages and Check used to register one after a failed refresh, or for a server nobody had signed in to. **Behaviour change:** a configured `client_credentials` server with no `clientId` is no longer registered by a run; sign in to it in Settings. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))
- Agents, stages and **Sign in** refresh one grant one call at a time. **Behaviour change:** **Sign in** now waits for a refresh already running.
- An agent session answers or stores a refresh only for the server whose sign-in holds, or held, the posted refresh token. The token endpoint a server names can no longer reach another server's tokens.
- Sign-in discovery sends the output of a `!command` header, as the connection does, not the command line. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))
- Dynamic registration names the client `Stageflow`, with the project's address, instead of the MCP adapter's `Pi Coding Agent`. A configured `oauth.clientName` or `clientUri` still wins; an existing registration keeps its name until you sign in again. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))
- A `403 insufficient_scope` fails the call without a retry and asks a person to sign out and in again; that sign-in asks for the wider scope. The scope is kept for that server URL, and dropped on a successful sign-in, on removal of the server, on a pasted `invalid_scope` answer, or after three unfinished sign-in attempts. ([#396](https://github.com/tejasghutukade/stageflow/issues/396))

The registration and refresh faults are in the MCP adapter; Stageflow guards them in its own code until the adapter changes.

## [0.73.93] - 2027-01-01

### Added
- `createHost({ hostProfile })`: per owner, a workspace name, an MCP address and help, sign-in, sign-out, people, usage and API key links, reported as `profile` in `GET /api/host-info`. The console shows the name in the rail header and command palette, a **Help and account** menu of the links given, and the address in **Settings → MCP server**. Addresses must be absolute `https` URLs without credentials; others are left out with a warning. See [Host profile](docs/embedding-a-host.md#host-profile). ([#405](https://github.com/tejasghutukade/stageflow/issues/405))

### Changed
- Only with `hostProfile` set: below `drive` the console leaves Guide out and shows no MCP address or config (a Host that is not managed keeps the control token field there; a managed one drops the section), and Notifications can be changed by every scope.

Without `hostProfile`, nothing changes.

## [0.73.92] - 2026-12-31

### Added
- Six ids for `STAGEFLOW_DISABLED_CAPABILITIES`: `channel_connections`, `evals`, `consumer_identity`, `a2a`, `public_inbound` and `github_polling`. Each hides its console items and refuses its routes and MCP tools with `403 capability_disabled`. What was saved is kept and runs nothing while the id is off; a saved trigger is listed with `adapter_status.state: "inactive"`. With `evals` off agents' groundedness evals score nothing; with `public_inbound` off a new Slack or Telegram webhook secret is refused; with `channel_connections` off preflight reports `capability_disabled` and checks no connection. See [Host capabilities](docs/host-capabilities.md). ([#403](https://github.com/tejasghutukade/stageflow/issues/403))

### Fixed
- With `inbound_email` off, `/api/triggers` and `save_trigger` refuse to save or enable an email trigger, and firing a saved one is refused. ([#403](https://github.com/tejasghutukade/stageflow/issues/403))

With nothing disabled, nothing changes.

## [0.73.91] - 2026-12-31

### Security
- A credential an MCP server echoes in a tool result is replaced with `[redacted]` before the model, the transcript, the log or a saved output file gets it, in agents and Pi stages: sign-in tokens, the entry's `headers` (all but the content ones and [setting headers](docs/mcp-servers.md#setting-headers) such as `X-Project-Id` or `X-Region`), secret `env` values, and secrets in the `url` and `args`. A `url` server's tool results, descriptions, error messages and failed responses are also stripped of the credentials sent to it, so `!command` header and bearer values are covered (not for a server with `caFile`); names, protocol versions and other protocol data are never changed. See [Credentials in tool results](docs/mcp-servers.md#credentials-in-tool-results). ([#395](https://github.com/tejasghutukade/stageflow/issues/395))
- Claude stages do not redact MCP tool results. A console `url` server with no `Authorization` header that carries a credential still fails a Claude stage with `oauth_backend_unsupported`, also when it needs no sign-in and so is no longer called by the Host. **Upgrade note:** in agents and Pi stages a working server may now answer differently: a header value of 8 characters or more is redacted wherever a tool result, description or failed response repeats it, even under an ordinary name such as `X-Channel`, unless it is a content or setting header.

### Fixed
- An agent session with an MCP server, over HTTP or stdio, no longer fails with a 30 s connect timeout. Sessions now connect their servers when they open.
- For the local owner, a console HTTP server that needs no sign-in, or has its own header such as `X-API-Key`, no longer ends `needs_auth` in a stage. A server with no `Authorization` header and no stored sign-in is asked once, without a token, whether it signs in, so preflight now makes that request. See [Which servers the Host calls](docs/mcp-servers.md#which-servers-the-host-calls).
- A signed-in server now receives the entry's own `headers`, from stages and agents. Those headers do not follow a redirect to another origin.
- A `403`, `408`, `429` or `5xx` answer to the sign-in check counts as no answer, not as "needs no sign-in".
- An MCP connection that fails before the session awaits it no longer raises an unhandled rejection.
- Not covered: the value a `!command` in a `command` server's `env` produces is not removed from tool results.

## [0.73.90] - 2026-12-31

### Added
- `createHost({ stores: { drafts } })` keeps Workshop chat sessions, builds and autosaves, Guide threads, other owners' Workshop model and, when `stores.authorSessions` is left out, Agent Author sessions, so they survive a replaced disk. New kernel interface `DraftStorePort` (`MemoryDraftStore`, and `createFileDraftStore`, which without a `hostOwner` option uses the Host owner of the Host calling it) with `defineDraftStoreConformance` in `stageflow/conformance`. The Host-wide `settings.json` still has no store. ([#408](https://github.com/tejasghutukade/stageflow/issues/408))

### Fixed
- On a Host serving several owners, Workshop chat sessions and Guide threads belong to the owner who started them: no other owner can list, read, continue or stop them. Sessions and threads written before this release are the Host owner's. ([#408](https://github.com/tejasghutukade/stageflow/issues/408))
- A Guide turn claims its thread before reading it, so a slow drafts store no longer lets it overwrite an earlier reply or a model change. ([#408](https://github.com/tejasghutukade/stageflow/issues/408))
- `POST /api/settings` `workshopModel` from an owner other than the Host owner changes only that owner's model, not the Host's.
- On a Host serving several owners, `sf archive` includes other owners' Workshop chats and Workshop model without `--include-secrets`, and never includes their Guide threads. ([#408](https://github.com/tejasghutukade/stageflow/issues/408))

A Host with one owner keeps its files where they were and sees no change.

## [0.73.89] - 2026-12-31

### Security
- A console MCP secret is bound to the origin (scheme, host, port) of the server it was saved for, or to the server's name for a `command` server, and fills no other entry, in a stage, an agent or Check. A project `.mcp.json` entry can no longer use a console server's secret, and an agent or Check no longer fills a console secret that no console server names. A stage's `secrets:` still fills secrets that belong to no server. Saving a server with a URL on another origin, or giving a secret URL a value on another origin, clears the binding, so the secret must be entered again; so does removing a `command` server or one whose whole URL is a secret, and replacing or removing a server whose origin cannot be told. A secret that a console server held stays out of project entries when it is entered again. Secrets saved earlier are bound on first use to the console entries that name them, when these share one origin. **Upgrade note:** a secret named by servers on two origins (earlier versions reused one name for the same pasted token) is no longer filled into either: paste the token into each server and save it, or keep one and enter the secret again. An agent chat that used a project `.mcp.json` entry with a secret set in the console, and no console server for it, now fails as unresolved: save that server in the console instead. A secret may not make up part of a URL's host or port. See [Which server a secret belongs to](docs/mcp-servers.md#which-server-a-secret-belongs-to). ([#394](https://github.com/tejasghutukade/stageflow/issues/394))

## [0.73.88] - 2026-12-31

### Added
- Four ids for `STAGEFLOW_DISABLED_CAPABILITIES`: [`host_settings`, `host_maintenance`, `usage_data` and `skill_install`](docs/host-capabilities.md). Each hides its console items and answers its API routes with `403 capability_disabled`, for every caller. All four are on by default. ([#402](https://github.com/tejasghutukade/stageflow/issues/402))

### Fixed
- `/api/health` and the MCP health tool no longer list other owners' run ids, whatever the capabilities.
- A refused start (`busy_capacity`, `busy_checkout`) no longer names other owners' runs, and with `host_maintenance` off gives no slot figures.
- The console follows `provider_setup` and `browser_sessions` when the Host operator switches them off: no Providers entry in Settings, provider links or setup note in the model picker; no saved browser logins, agent Browser toggle or live view. The `live-view` routes are refused, and an agent cannot be given the browser.

## [0.73.87] - 2026-12-31

### Changed
- [The data directory page](docs/data-directory.md#an-embedded-host-on-a-replaced-disk) says, for every **keep** row, which `createHost` option keeps it when the disk is replaced, or that it is not covered: `settings.json`, Workshop builds and chats and Guide chats have no store. It now lists `guide/threads/`, which `sf archive` does not include. ([#357](https://github.com/tejasghutukade/stageflow/issues/357))

## [0.73.86] - 2026-12-31

### Added
- The Host logs a `stage.heartbeat` line for each running stage every 60 seconds: run id, stage id, attempt, elapsed time, last activity and the name of the tool still running, never its output or arguments. `STAGEFLOW_STAGE_HEARTBEAT_SECONDS` sets the interval (`0` turns it off). ([#208](https://github.com/tejasghutukade/stageflow/issues/208), [docs/agent-runtime.md](docs/agent-runtime.md#stage-heartbeat))

### Fixed
- With `SF_ENGINE=next`, a stage resumed by an operator answer reads as running again instead of `waiting_for_input`.

## [0.73.85] - 2026-12-31

### Changed
- `MemoryArtifactStore` searches as the SQLite full-text index does: whole words with the last term as a prefix, over title, description, tags, summary, owner text and the body of the last write, ignoring case and Latin accents. It no longer matches the id or the middle of a word. ([#269](https://github.com/tejasghutukade/stageflow/issues/269))
- `defineArtifactStoreConformance` now requires these search rules, and that a `substring` owner filter searches the owner columns only and ignores the case of A to Z only. A store that matches more, or does not search the body, now fails the suite.
- `ownerSubstringMatches` and `ownerSubstringText` lowercase A to Z only, as SQLite does. The SQLite store folds the filter value itself the same way.

### Fixed
- `MemoryArtifactStore` no longer matches the owner key (`stage:`, `agent:`) in a `substring` owner filter.
- An `owner` filter typed with a capital letter outside ASCII (`Équipe`) now matches that owner in the SQLite store.
- A search for a capital letter outside ASCII (`Équipe`) now finds an expired row, and every row while the full-text index is unavailable.
- `MemoryArtifactStore` splits and folds non-ASCII words as the SQLite full-text index does (`ё`, Hangul, Greek final sigma, `µ`, Indic vowel signs).

## [0.73.84] - 2026-12-31

### Added
- A stage that fails on a provider error now says why. The `failed` event carries `provider_error` (class, HTTP status, code, network cause codes, request id, provider, model, retries used, whether usage was zero), the run summary carries `failed_provider_error`, and the next engine's `AttemptFailed` event carries `providerError`. The console, `get_run`, `sf runs show` and the debug bundle show it. ([#206](https://github.com/tejasghutukade/stageflow/issues/206), [docs/providers.md](docs/providers.md#provider-errors))
- A model ref that is matched to a different model id is recorded as a `model_remapped` stage event and shown on the stage in the console. When that model is not found, the reason names both ids.

### Changed
- The failure reason is now `provider error: <class>: <short text>`. The short text no longer carries the provider's response body.
- Retries are set explicitly and go by error class: up to 3, only for `network_reset`, `network_timeout`, `rate_limit`, `provider_5xx` and a `stream_interrupted` turn that used no tokens. Retries inside one request by the provider SDK are off.

### Fixed
- The request after a dropped connection is sent over a new connection, not another pooled one that may be stale.

## [0.73.83] - 2026-12-31

### Added
- `createHost({ fileChoice: false })`: the Host picks the folder and file names of what a user creates, from the item's id, without writing over anything. It is reported as the `file_choice` capability. A run is saved as a pipeline and task without paths. The console then asks for no folder or file name and shows no file paths when pipelines, stages, tasks, agents, functions, triggers, evals and datasets are created, edited and run. Over the API and MCP, `directory`, `pipeline_directory`, `filename` and `pipelineFilename` may be left out. The default (`true`) is unchanged. ([#374](https://github.com/tejasghutukade/stageflow/issues/374))

### Changed
- On a Host with one project the console shows no project list, name or column, and the save dialog hides a project list with one entry.
- A taken name is reported as `<Kind> name "<id>" is already in use`, with no file path, for pipelines, stages, tasks, triggers, evals, datasets, agents and functions. Codes and statuses are unchanged.
- MCP `write_task`, `write_stage`, `write_pipeline` and `import_task` no longer require the folder or file name in their input schema; a Host that offers the choice still answers with the same "is required" error.

### Fixed
- With the workspace unavailable and one writable project, a write with no `project_root` now goes to that project.
- Creating a stage or pipeline no longer refuses an id because a file of another kind (a task, or a stage) in the same folder has it.

## [0.73.82] - 2026-12-31

### Added
- The run records who changed it. Abandon, cancel, retry, resume, recovery and gate decisions carry `actor: { caller_id, surface, client?, actor_id?, actor_name? }` on the events they write (next engine: on its operator events). `caller_id` is null when there is no control token, `actor_id` and `actor_name` are the person `resolveOwner` named, and `client` (`console` or `cli`, from `X-Stageflow-Client`) is unverified. See [MCP: Audit and who changed a run](docs/mcp.md#audit-and-who-changed-a-run).
- `get_run` and `GET /api/runs` report `failed_by`, and `sf runs show` and the console say `Abandoned by <who> via <client or surface> at <time>`.
- Every run-changing HTTP route and MCP tool writes an audit record, with `target_stage_id` for stage actions. Run GC writes `gc_runs` when it executes.

### Fixed
- Abandoning a stage records one `failed` event: the scheduler that runs the stage writes it, and the Host writes it only when no scheduler does. This includes a stage abandoned during a retry. ([#207](https://github.com/tejasghutukade/stageflow/issues/207))

## [0.73.81] - 2026-12-31

### Fixed
- A file a stage published from its run folder still opens after that folder is gone, for example when the Host's disk was replaced: `GET /api/runs/<id>/artifact` returns the published copy of that run's file to the run's owner, and `GET /api/runs/<id>` still lists it on its stage. Running the pipeline again does not change what an earlier run's files open, so a version that holds a run's copy is now kept past `STAGEFLOW_ARTIFACT_VERSIONS_KEEP` until the run is deleted or purged. Only files published from then on are covered. A file that was never published reads as not found, also when the whole run folder is gone. ([#386](https://github.com/tejasghutukade/stageflow/issues/386))

### Changed
- **Breaking for other artifact stores:** `defineArtifactStoreConformance` now requires `ArtifactStorePort.listRunFiles`, a row per published file from `AttemptPublishInput.path`, `runFile` on `listVersionsForPrune` rows, and `expireIndexedRun` forgetting a deleted or purged run's files. The method is optional in the type, so an older store still loads and behaves as before. `stageflow/kernel` adds `listRunPublishedFiles` and `readRunPublishedFile`. The SQLite store adds a table (schema 50).

## [0.73.80] - 2026-12-31

### Fixed
- **Open artifact** on a waiting approval gate opens the file instead of an empty run page, also when the run store lists no stage artifacts: the console finds the stage from the gate's own file list or a `stages/<id>/` path, and otherwise keeps the current stage. The gate stays on screen, the lower pane opens to full height so the file is visible above it, and the gate's Accept and Reject buttons stay pinned in view while the **Artifacts** tab is open. A linked file the Host cannot serve says **File not found**. ([#371](https://github.com/tejasghutukade/stageflow/issues/371))

## [0.73.79] - 2026-12-31

### Fixed
- **Start a run** no longer offers a task and pipeline from different projects and then fails with `Task not found`. With several projects it shows each one's project, opens with a pair from one of them, and picking from another project clears the other half and says why. The selected task and pipeline are scrolled into view. The copied `sf run` command then carries `--project-root`. ([#370](https://github.com/tejasghutukade/stageflow/issues/370))
- `POST /api/runs` with a task that is only in another of the caller's projects now answers `400 task_project_mismatch`, naming both projects, instead of `404 task_not_found`. MCP `start_run` answers the same for `task_path`.
- `sf run --project-root workspace` no longer fails with `project_root must be an absolute path`.

## [0.73.78] - 2026-12-31

### Fixed
- With the Host capability `local_tool_servers` off, URL MCP entries that run a command or read the Host's environment are refused for every owner, the Host owner included, on save, import, Check, in stages and in agents, and environment-reading fields are dropped at run time. `${NAME}` placeholders keep working; in `bearerToken`, `oauth` and `caFile` they are now filled by the same scope rules as `headers`, so a name outside those rules fails as unresolved. Nothing changes with the capability on. See [Host capabilities](docs/host-capabilities.md#mcp-entries-with-local_tool_servers-off).
- Stage workers now receive `STAGEFLOW_DISABLED_CAPABILITIES`, so a switched-off capability also holds inside them.
- With `local_tool_servers` off, listing and resolving skills loads no Pi extension, so an MCP adapter named in Pi settings no longer starts command servers there. Skills, those of Pi packages included, are still listed.

## [0.73.77] - 2026-12-31

### Added
- `edit_stage_artifact`: a stage can change part of an artifact this attempt wrote, with the same paths as `write_stage_artifact` and the same input as `edit`, on the Host, in a checkout, in a container and on the Claude backend. The rest of the file is left as it is. ([#372](https://github.com/tejasghutukade/stageflow/issues/372))
- `createHost({ builtinTools })` limits the built-in tools (`read`, `bash`, `write`, `edit`, `grep`, `find`, `ls`) the Host's stages get, in the Host and in the stage worker. A tool left out is not registered or named in the stage prompt. A browser stage needs `bash`. A `cursor/...` stage fails when any tool is left out, because Cursor runs its own file and shell tools. Default: all of them.

### Changed
- The stage prompt says which folder the built-in tools work in and that artifacts are changed only with the artifact tools.
- The `draft-with-approval` starter revises its draft with `edit_stage_artifact`. Starters already copied into a workspace are not rewritten.

### Fixed
- `read` or `edit` on the bare name of one of the attempt's artifacts now says it is an artifact and names the right tool, instead of only `ENOENT`. ([#372](https://github.com/tejasghutukade/stageflow/issues/372))

## [0.73.76] - 2026-12-31

### Added
- Scopes per request: `read` (see everything the owner has), `drive` (also create, edit, run and answer gates) and `manage` (also connections, secrets, MCP servers, A2A callers, consumer identity and Host settings). An embedded Host's `resolveOwner` may answer `{ owner, actor: { id, name?, scope } }`; the actor only narrows what the control token allows. The server refuses with `403 insufficient_scope`, MCP lists only the tools the request may call, audit records carry `actor_id`, the Guide and agents act with the person's scope, and `GET /api/host-info` tells the console, which hides or disables the rest. Writing, enabling, publishing or approving an agent that holds `manage` tools needs `manage`, and agents without them stay at `drive` in turns no person started. See [MCP: Scopes](docs/mcp.md#scopes) and [Embedding a Host: Who is asking](docs/embedding-a-host.md#who-is-asking). ([#365](https://github.com/tejasghutukade/stageflow/issues/365))

### Changed
- The control token and named tokens are `manage`; they keep the access they had.
- **The read token (`STAGEFLOW_READ_TOKEN`) can no longer read connections**: `GET /api/connections*`, `GET /api/email/accounts*`, `GET /api/mcp-secrets` and a project's `connections.yaml` need `manage`. It is still refused on `/mcp`.
- `403` for a token or actor below a route's scope answers `{ "error": "insufficient_scope", "code": "insufficient_scope", "required_scope" }` instead of `{ "error": "Forbidden" }` (`/api/update*` keeps `code: "update_not_allowed"`).
- TypeScript: `OwnerResolver` may now return `{ owner, actor }`. A caller that invokes a resolver itself has to handle both shapes.

## [0.73.75] - 2026-12-31

### Added
- `createHost({ stores: { sends, mailboxes } })`: an embedded Host can keep what it has sent over channels and email, and how far each mailbox was read, in its own stores, so a Host whose disk is replaced does not send a message again, or repeat or miss mail. `SendLedgerStore` (both kinds of send, keyed by owner, kind, scope, account or connection and operation key) and `MailboxStore`, with `MemorySendLedgerStore` and `MemoryMailboxStore` in `stageflow/kernel` and `defineSendLedgerStoreConformance` and `defineMailboxStoreConformance` in `stageflow/conformance`. A message goes out only after its record is reserved, and a record left pending reads as an unknown outcome and is never resent. Without them the local files are unchanged. A Host with either store has no stage worker, as with any injected store. ([#362](https://github.com/tejasghutukade/stageflow/issues/362))

## [0.73.74] - 2026-12-30

### Changed
- **Breaking on an embedded Host serving several owners:** only the Host owner's work uses the Host's secrets. For every other owner (stages, agents, functions, channels, triggers and task imports):
  - a stage's `secrets:` can name only that owner's console secrets, which fill its MCP servers. A Host environment secret (`GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `STAGEFLOW_SECRET_REGISTRY` names) or file credential fails as `stage.unknown_secret`;
  - stages and agent shells get the fixed stage environment only, without `STAGEFLOW_STAGE_ENV_ALLOW` or `STAGEFLOW_STAGE_ENV_PASSTHROUGH` names, and an agent shell gets a `HOME` of the owner's own;
  - function `env` bindings, `env:` connection references and plain trigger `secretRef` names read nothing from the Host's environment (use `store:` references);
  - a Cursor model's stage worker, agent session or Workshop session gets only the key the secret source holds for the owner, never the Host's `CURSOR_API_KEY` or `CURSOR_API_KEY_FILE`. The built-in file holds that key for the local owner only, so another owner's Cursor stages and sessions fail without one;
  - every git command run for them gets the fixed stage environment and no Host `HOME` or git configuration (filters, hooks, credential helpers), and repository clones and fetches, skill clones and issue imports use no Host token, so they reach public repositories only.

  Model calls the Host process makes itself still use the Host's model access for every owner. A stage's shell is not a sandbox: it runs as the Host's operating system user and can read the Host process's environment and files.

  The Host owner and single-owner installs see no change. See [Embedding a Host: Secrets of several owners](docs/embedding-a-host.md#secrets-of-several-owners). ([#361](https://github.com/tejasghutukade/stageflow/issues/361))

## [0.73.73] - 2026-12-30

### Added
- `createHost({ stores: { config } })`: keep channel connections, A2A configuration, console MCP servers and email accounts in your own store, so a Host whose disk is replaced keeps them. `stageflow/kernel` exports `HostConfigStore`, `HostConfigKey`, `HostConfigStoreError` and `MemoryHostConfigStore`; `stageflow/conformance` has `defineHostConfigStoreConformance`. The values are the texts the files hold. With a store given, none of those files is read or written, project-root `connections.yaml` and `a2a.yaml` included. Without one, the files and their formats are unchanged. See [Embedding a Host: Host configuration](docs/embedding-a-host.md#host-configuration). ([#361](https://github.com/tejasghutukade/stageflow/issues/361))

### Changed
- Console MCP servers are kept per owner, in the console, over MCP and in stages. **Breaking on an embedded Host with any owner other than the local owner, even a single one** (its old list is not copied): only the local owner keeps `$STAGEFLOW_HOME/mcp/.mcp.json`. Every other owner, a Host owner that is not the local owner included, starts with an empty list in `$STAGEFLOW_HOME/owners/<digest>/mcp/.mcp.json`, and saves and removes its own URL servers. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))
- **Breaking on such a Host:** only the Host owner may save, import, probe or run an MCP server that starts a command on the Host or reads its environment, whether the entry is saved from the console or in a project's `.mcp.json`. Every other owner uses URL servers with their own headers. A save or import of theirs that names Host variables (`env`, `bearerTokenEnv`) or a sign-in setting (`bearerToken`, `auth`, `oauth`) is refused (`403 host_owner_only`, `400 unsupported_auth`). This also applies to a run started with `host.manager.startRun` for such an owner. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))
- **Breaking on such a Host:** `${NAME}` in another owner's MCP server is filled from that owner's console secrets only, never from `STAGEFLOW_MCP_ENV_ALLOW`, the Host's environment or the stage's environment. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))
- **Breaking on an embedded Host with any owner other than the local owner:** MCP sign-ins (OAuth) are the local owner's. Another owner gets `403 local_owner_only` and `not_authenticated`, connects without a stored sign-in, and sends a token in a header instead. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))
- **Breaking on such a Host:** email accounts are the Host owner's. Every `/api/email` route answers another owner `403 host_owner_only`, and a stage of another owner that names an account fails with `EMAIL_UNAUTHORIZED`. A Host with one owner sees no change. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))

### Fixed
- Another owner's URL MCP server that needs no sign-in runs in a stage. An owner the secret files keep no console MCP secrets for has none, instead of failing to resolve its MCP servers. Agent Author's connection list is the request owner's. Each owner's cached MCP tool list is its own, and `includeTools`, `excludeTools` and `approveTools` written with prefixed tool names or globs apply to every owner's server alike. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))
- A connections configuration that does not load fails a stage that runs in the stage worker, whether or not the stage uses a channel. ([#361](https://github.com/tejasghutukade/stageflow/issues/361))

## [0.73.72] - 2026-12-30

### Changed
- On a Host serving several owners, a write of a pipeline, task, trigger, eval, dataset or manifest (HTTP, MCP and the Workshop) needs a root its owner owns, and otherwise fails with `project_root_not_owned`. With no `project_root`, an owner other than the Host owner writes to its own default root, never to the workspace catalog. Such an owner sees the workspace catalog read-only, or, when the Host names it a `defaultProjectRoot`, not at all. A Host with one owner sees no change. See [Embedding a Host: Catalog of several owners](docs/embedding-a-host.md#catalog-of-several-owners). ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- **Breaking on such a Host:** an owner other than the Host owner can no longer register a folder that is, holds or sits inside another owner's folder (a registered root, the Host's own folders, or a default root the Host names another owner it has seen): `400 project_root_overlaps`. Several owners can no longer register one folder to share it; the Host owner shares a folder by registering it. Overlapping registrations already stored keep running but give an owner other than the Host owner no write access. A default root of an owner the Host has not seen cannot be refused. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- **Breaking on such a Host:** a root several owners registered is now read-only for every one of them, the Host owner included, so the Host owner can no longer write catalog definitions there. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- **Breaking on such a Host:** an owner other than the Host owner can no longer use a root inside the Host's own project folder or the workspace catalog, unless it is, or is inside, the `defaultProjectRoot` the Host names for that owner. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- **Breaking on such a Host:** a run of an owner other than the Host owner works in a project the owner sees (its own, a shared catalog or the workspace catalog). A pipeline or task file outside that project is refused, on a new run and on a re-run. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- **Breaking on such a Host:** such a run with no `project_root` uses the project that holds its pipeline file, else the owner's default root or the one root it owns; otherwise it fails with `project_root_required`. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- **Breaking on such a Host:** a task `checkout` path must be inside a root the owner owns, and a worktree checkout (`checkout: { branch, base }`) is refused. This also applies to runs already queued or resumed. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))
- The Host waits at most two seconds for `defaultProjectRoot`. An owner it fails or is late for does not see the workspace catalog until it answers. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))

### Fixed
- For an owner other than the Host owner, a path, a `catalog` entry or a link that leads out of a root is not followed, for reading or writing. Workshop builds and autosaves belong to the owner of their project root. Roots are compared as the filesystem spells them. ([#375](https://github.com/tejasghutukade/stageflow/issues/375))

## [0.73.71] - 2026-12-30

### Fixed
- On the next engine (`SF_ENGINE=next`), stages that are ready together now start together when no `STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN` limit is set. They ran one at a time, and the engine shadow run reported `ENGINE_INVALID_INPUT`. A `maxActiveStagesPerRun` option now means the same on both engines: zero, a negative number or a non-number means no limit (`STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN` is not read in that case), and a fraction is rounded up. ([#373](https://github.com/tejasghutukade/stageflow/issues/373))

## [0.73.70] - 2026-12-29

### Added
- `stageflow/host`: `createHost({ secrets })` takes a `SecretSource`. Channel, trigger, A2A caller, consumer identity and console MCP secrets and the Cursor key then live there for every owner, and the Host reads and writes no secret file, so a Host whose disk is replaced keeps them. Claude and Cursor stages are unavailable on such a Host, as with injected stores. See [Embedding a Host: Secrets](docs/embedding-a-host.md#secrets). ([#360](https://github.com/tejasghutukade/stageflow/issues/360))
- `stageflow/kernel`: `MemorySecretSource` and the `SecretChange` type. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))

### Changed
- **`SecretSource`**: `defineSecretSourceConformance` now also stores a 16 KB `mcp` value of several lines. Breaking for a source that refuses one. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))
- On a Host serving several owners, only the Host owner can save, import or remove console MCP servers, which every owner shares. Another owner gets `403 host_owner_only`. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))

### Fixed
- Consumer identity setup changes run one at a time, and an order API setup changes its secrets and address together or not at all. While one is being saved, order calls answer unavailable for a moment, so the new credential is not sent to the old address. If the Host stops part way through an address change, or a failed change cannot be undone, the order API comes back unconfigured and has to be entered again. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))

## [0.73.69] - 2026-12-29

### Changed
- The Host reads and writes every secret (channels, triggers, A2A callers, consumer identity, console MCP servers, the Cursor key) through the asynchronous `SecretSource`, not a synchronous view of the credential files. File names, formats and modes are unchanged. This is the first step to a Host that takes its own secret source. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))
- **`ConsumerIdentityRuntime`** (package root export): `status()`, `enable()`, `disable()`, `setEngine()` and `clearOrders()` now return promises. Breaking for an embedder that calls them directly. With no signing key after a restart, `testOrders()` answers `no_signing_key` instead of `not_configured`. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))

### Fixed
- A console MCP secret saved after a Host's first function call is now refused as a function's environment binding at once, not after a restart. ([#360](https://github.com/tejasghutukade/stageflow/issues/360))

## [0.73.68] - 2026-12-29

### Added
- `stageflow/host`: `createHost({ triggerDefinitions: "store", evalDefinitions: "store" })` keeps triggers, and evals with their datasets, in `stores.catalog`, as `pipelineDefinitions` and `taskDefinitions` do for pipelines and tasks. A Host that starts on an empty disk has them back, and its schedules fire without anyone opening the console. Files stay the source by default. See [Embedding a Host: Where catalog definitions live](docs/embedding-a-host.md#where-catalog-definitions-live). ([#359](https://github.com/tejasghutukade/stageflow/issues/359))

### Changed
- **`CatalogDefinitionStore`**: a store must keep a text of up to 50 MB (`DATASET_LIMITS.maxFileBytes`) whole. Breaking for another implementation with a lower limit: `defineCatalogDefinitionStoreConformance` puts and reads a 5 MB dataset. ([#359](https://github.com/tejasghutukade/stageflow/issues/359))

### Fixed
- With `pipelineDefinitions` or `taskDefinitions` in the store, a project with no pipeline or task yet kept losing edits to `stageflow.yaml`: each sync wrote the stored one back. The file now wins until there is a definition to tell a new disk by. ([#359](https://github.com/tejasghutukade/stageflow/issues/359))
- Roots in `STAGEFLOW_ENSURE_PROJECT_ROOTS` are registered before definitions kept in the store are synced at start, so a root registered for the first time is restored too. ([#359](https://github.com/tejasghutukade/stageflow/issues/359))

## [0.73.67] - 2026-12-29

### Added
- `stageflow/kernel` exports `EvalStoreError`, `EvalErrorCode`, `EVAL_LIMITS`, `BUCKET_TAG_PREFIX`, `SuggestionInput` and `SuggestionRow`, so an eval store built outside Core can throw the class the HTTP routes and MCP tools recognise. ([#261](https://github.com/tejasghutukade/stageflow/issues/261))
- **`RevisionStore`**: new `CatalogChannelError` code `revision.storage_failed` for a storage failure, with `revisionStorageFailed()` to build it. Any method may throw it, and it carries no SQL, values, hashes or source text. Core's stores throw it instead of a raw error, and log the driver's error code (never its message). Breaking for other implementations: every method must now report a storage failure as this error and let no raw driver error through; no conformance case checks it. Publishing or listing channels (`sf publish`, `/api/channels`, MCP `publish_channel`) reports it with that code (HTTP `500`); a store failure while publishing a pipeline's files was reported as `pipeline.invalid`. ([#261](https://github.com/tejasghutukade/stageflow/issues/261))

### Changed
- **`RevisionStore`**: `listChannels` returns names in byte order. `MemoryRevisionStore` used locale order; the SQLite store is unchanged. `stageflow/kernel` exports `compareChannelNames`. Breaking for another implementation that sorts differently: `defineRevisionStoreConformance` checks the order. ([#261](https://github.com/tejasghutukade/stageflow/issues/261))
- `defineEvalStoreConformance` checks that a store's coded errors are `EvalStoreError`, not only that the code matches. An implementation that throws its own class now fails it. ([#261](https://github.com/tejasghutukade/stageflow/issues/261))

## [0.73.66] - 2026-12-29

### Changed
- `AGENTS.md`: AI agents working on an assigned issue report other work as a comment on that issue instead of opening new issues or choosing the next one.

## [0.73.65] - 2026-12-29

### Added
- Console run detail **Snapshot** reads `GET /api/runs/:id/catalog-snapshot`: pinned revision sources (or the stored inline pipeline body), plus per-file disk status vs the current catalog. **`POST /api/runs/:id/save-catalog`** writes an inline run's pipeline and task to new catalog files (`create` only; never overwrites, and keeps neither file if one cannot be written). ([#348](https://github.com/tejasghutukade/stageflow/issues/348))
- `stageflow/host`: `createHost({ pipelineDefinitions: "store", taskDefinitions: "store" })` keeps pipeline and task catalog files in `stores.catalog` (`CatalogDefinitionStore`). Files stay the source by default. With the store as the source, the Host writes an owned root's files from the store on sync (restoring a fresh disk, replacing a hand edit) and imports new pipeline, task and manifest files and the files pipelines read. Sync never removes a file, leaves other YAML (CI workflows, evals, triggers) alone and does not write through symbolic links. `stageflow/kernel` also exports `CatalogPath`, `catalogPath` and `CatalogSourceError` for store implementers. The same files give the same pipeline revision hash from disk or from the store. Rows are owner-scoped. `MemoryCatalogDefinitionStore` and `SqliteCatalogDefinitionStore` pass `defineCatalogDefinitionStoreConformance`. See [Embedding a Host: Where catalog definitions live](docs/embedding-a-host.md#where-catalog-definitions-live). Publishing a revision to another Host, portable references and revision cleanup are not in this change; see [Hosted pipelines: remaining work](docs/hosted-pipelines.md).

### Changed
- MCP `start_run` and the Stageflow skills state that inline `pipeline` / `task` are for one-off runs; catalog authoring tools are for pipelines and tasks the user wants to reuse. ([#348](https://github.com/tejasghutukade/stageflow/issues/348))
- Runs pin a complete snapshot: inline and single-stage runs record a catalog revision, skills are stored with their contents, and retry or resume reuses the resolved model and MCP setup. Editing or deleting a function or skill after a run starts does not change that run. A revoked MCP server or a rotated credential is respected, and a retry fails with `mcp_setup_changed` when a server's command, url or `args` changed. Secrets and credentials are still never stored; MCP header values are no longer written to the run manifest. ([#347](https://github.com/tejasghutukade/stageflow/issues/347))

### Fixed
- **Start fresh / `from_run`** copies run-supplied skills from the source run workspace into the new run and returns `run_skills_unavailable` when they are missing or no longer match what was sent. A stage that uses a run-supplied skill no longer cuts its run manifest entry down to `SKILL.md`. Console tooltips and MCP/docs clarify that stage **retry** keeps the run's pinned revision while **Start fresh** uses the current pipeline file (stored inline body when applicable). ([#346](https://github.com/tejasghutukade/stageflow/issues/346))

## [0.73.64] - 2026-12-29

### Added
- `stageflow/kernel` exports `createIdentityStore(tables, now?)`: Core's consumer identity rules (admission, sessions, grants, narrowing, step-up, revocation) over a store's own async tables, with the types it takes (`IdentityTables`, `IdentityRows`, `IdentityRowReads` and the row types). An identity store on an async database driver can be built outside Core without copying a rule. See [Build an identity store](docs/kernel-interfaces.md#build-an-identity-store). ([#354](https://github.com/tejasghutukade/stageflow/issues/354))

### Changed
- **`IdentityStorePort`**: a replayed assertion now rejects with `ConsumerAccessError` and the new code `identity.replayed`, from every store. It was a database error (`UNIQUE constraint failed: identity_replays`). Web chat and token admission still answer `identity.verification_required`. Breaking for another implementation: `defineIdentityStoreConformance` checks the code. ([#354](https://github.com/tejasghutukade/stageflow/issues/354))
- **`IdentityStorePort`**: which workspaces a store accepts is now the store's choice. Core's stores still hold one each, and existing identity databases open as before. `defineIdentityStoreConformance` accepts a store that refuses a second workspace or one that keeps it apart. ([#354](https://github.com/tejasghutukade/stageflow/issues/354))
- `defineIdentityStoreConformance` checks overlapping calls (a step-up token, an OIDC state, an assertion and an expected revision each used several times at once; a revoke racing a `bind` and a narrowed session), that a refused call leaves nothing behind, and that assigning a person again replaces their account and permission. A store that is not atomic can now fail it. ([#354](https://github.com/tejasghutukade/stageflow/issues/354))
- internal: each identity store call runs in one transaction, change listeners run after it commits, and `close()` waits for calls already made. ([#354](https://github.com/tejasghutukade/stageflow/issues/354))

## [0.73.63] - 2026-12-28

### Changed
- internal: email trigger state is behind an interface (`EmailTriggerStorePort`, owner on every call); no behaviour change to the API or console (#241).
- The default email trigger database moved from `<project>/.stageflow/email-triggers.db` to a file per project root under `$STAGEFLOW_HOME/email-triggers/`. The old file is copied on first start, only once, and left in place with an `email-triggers.db.imported` marker. A different `$STAGEFLOW_HOME` starts with no rules. A downgrade reads the old file as it was at the upgrade, so rules changed or deleted since then come back as they were.

### Added
- `createHost({ stores: { emailTriggers } })`; `stageflow/kernel` exports `EmailTriggerStorePort` and `MemoryEmailTriggerStore`, and `stageflow/conformance` exports `defineEmailTriggerStoreConformance`.

## [0.73.62] - 2026-12-28

### Docs
- Engine events: the `ContinueLoop` row and the harness's feedback-loop notes no longer read as if a loop source may succeed without `feedback_loop`. The envelope tool rejects such a success on both engines; `decide` treats any action other than `send_back` as continue, and the dual-engine harness adds `continue` itself (#309).

## [0.73.61] - 2026-12-28

### Fixed
- Standalone MCP `write_task` (omit `path`) and REST `POST`/`PUT /api/tasks` now read and write `run_branch_template`, `git_identity`, and object-form `checkout`, matching task YAML the loader already accepts. ([#340](https://github.com/tejasghutukade/stageflow/issues/340))

## [0.73.60] - 2026-12-28

### Changed
- `/api/health` `disk.published_artifact_count`, the published-artifact store report `artifact_count`, and `sf doctor`'s published-artifact store line count distinct store-backed artifact keys from `listStoredVersions` (matching `published_version_count` after #328). `disk.indexed_artifact_count` and the doctor line's optional indexed suffix expose indexed stage catalog rows separately when the store implements `countIndexedArtifacts`; otherwise the indexed count is zero. Not a breaking change for `ArtifactStorePort`. ([#337](https://github.com/tejasghutukade/stageflow/issues/337))
- **`ArtifactStorePort`**: optional `countIndexedArtifacts` for indexed-artifact inventory. `defineArtifactStoreConformance` checks it on Core implementations. `countArtifacts` is unchanged and unused by Core for published inventory. ([#337](https://github.com/tejasghutukade/stageflow/issues/337))

## [0.73.59] - 2026-12-28

### Changed
- OpenRouter stage, agent, Workshop and Guide sessions now cap the model's output at 32768 tokens by default, so a low OpenRouter balance is not reserved against the catalog's full output limit. `STAGEFLOW_OPENROUTER_MAX_TOKENS` raises or lowers the cap; `0` restores Pi's catalog limit. A lower catalog or `models.json` `maxTokens` still wins, and an explicit `providers.openrouter.modelOverrides["<model>"].maxTokens` is kept. Process-mode stage workers receive the same env. Other providers are unchanged. ([#320](https://github.com/tejasghutukade/stageflow/issues/320))

## [0.73.58] - 2026-12-28

### Added
- Pi stages now fail when the model sends nothing for 180 seconds (`STAGEFLOW_STAGE_STALL_SECONDS`; `0` turns the watchdog off). The budget is independent of `timeout_ms` and of `STAGEFLOW_AGENT_STALL_SECONDS`. A stall is treated as a timeout: the session is kept and Resume continues the same attempt. Time spent in a running tool, including `ask_operator`, compaction, and Pi auto-retry backoff, is not counted. Invalid values stop Host boot. The Claude backend has no stall watchdog. ([#322](https://github.com/tejasghutukade/stageflow/issues/322))

## [0.73.57] - 2026-12-28

### Fixed
- MCP `stage_action` with `action: retry` or `recover` waited until the new attempt finished, so a retried `ask_operator` stage held the call until the gate was answered or 30 minutes passed. Both now return as soon as the attempt is scheduled, matching REST retry. REST recover does the same. Follow with `wait_run` or `list_waiting`. A wait timeout on an in-process retry no longer rolls the run status back while the attempt is still live. ([#323](https://github.com/tejasghutukade/stageflow/issues/323))
- Cancelling a run left never-started stages in mixed `failed`/`skipped` states, and the next engine left them `pending`. Never-started stages now end `skipped`; stages that had started end `failed` with the cancel reason. The cancelled gate is recorded failed once. `docs/mcp.md` now lists `cancel_run`'s required `reason`. ([#330](https://github.com/tejasghutukade/stageflow/issues/330))
- Retrying a failed stage from a manager that did not start the run could return `run_not_retryable` while the original start was still writing the run to `failed`. Retry now waits up to 5 seconds for that persisted status to leave `running` when no stage is still active, then returns the usual eligibility result.

## [0.73.56] - 2026-12-28

### Fixed
- Creating a trigger, eval, or dataset outside the catalog roots configured in `stageflow.yaml` (`save_trigger`, `POST /api/triggers`, `save_eval`, `POST /api/evals`, datasets, and sample install) now registers the exact save folder in `catalog.triggers`, `catalog.evals`, or `catalog.datasets` when a readable `stageflow.yaml` exists and the folder is not already scanned (pipeline/task writes still collapse `workshop/*` and `pipelines/*` to shared roots). Missing or unreadable manifests are left unchanged; pipeline creation still succeeds without creating `stageflow.yaml`, while trigger creation returns `422` when the manifest is missing (same as before). Manifest updates are serialized and written atomically; pipeline creation rolls back and returns `500` when the manifest write fails after the pipeline file was saved. When the manifest write fails after a trigger/eval/dataset save, the answer is success with a `warnings` entry; when the file would still not appear in the catalog scan (`catalog.exclude`, filename pattern, and similar), a listing warning is included too. Saving a trigger to the project root (`.`) is refused unless `.` is already a trigger root. `save_trigger` and `POST /api/triggers` default the directory to `triggers`. Duplicate trigger ids at the target path return `409` instead of overwriting. **Note:** registering a folder also lists any `*.trigger.yaml` already under that folder with `enabled: true`, so schedules in that folder can start firing. `POST /api/triggers` still defaults new triggers to `enabled: true`. ([#321](https://github.com/tejasghutukade/stageflow/issues/321))

## [0.73.55] - 2026-12-28

### Fixed
- Docker Compose local builds now pass `STAGEFLOW_BUILD_SHA` as a build arg (default `unknown`; set with `STAGEFLOW_BUILD_SHA=$(git rev-parse HEAD)` so `/api/health` `build_sha` matches your checkout). ([#326](https://github.com/tejasghutukade/stageflow/issues/326))
- `sf doctor`, `sf restore` integrity, and `/api/health` `published_version_count` no longer treat indexed stage artifacts (NULL `storage`) as missing store-backed content; `defineArtifactStoreConformance` checks `listStoredVersions` for this. ([#328](https://github.com/tejasghutukade/stageflow/issues/328))
- `sf doctor` credentials checks now match Host boot: only non-empty `STAGEFLOW_PROVIDER_*_API_KEY` / `_FILE` values count; whitespace-only env values are ignored at boot and for eval judge env keys. Doctor now fails when both `_API_KEY` and `_API_KEY_FILE` are set for a provider and warns when a `_FILE` path is unreadable (provider ids only, never key material). ([#329](https://github.com/tejasghutukade/stageflow/issues/329))

## [0.73.54] - 2026-12-28

### Added
- `test_function` and `POST /api/functions/<id>/test` accept `args` for tool-kind functions; the value is wrapped like a real tool call and `input_schema` is validated. `input` still means the whole execution context. ([#327](https://github.com/tejasghutukade/stageflow/issues/327))

### Fixed
- Host MCP tools with a required enum field now say `<field> is required: …` when the field is missing, instead of the misleading "Invalid option" message. ([#331](https://github.com/tejasghutukade/stageflow/issues/331))
- `write_stage_artifact` accepts this attempt's run-relative path and no longer nests a doubled `stages/.../artifacts/` prefix; foreign stage or attempt prefixes are rejected. ([#332](https://github.com/tejasghutukade/stageflow/issues/332))

## [0.73.53] - 2026-12-28

### Fixed
- Standalone MCP `write_task` (omit `path`) and REST `POST`/`PUT /api/tasks` now read and write task `input`; unknown standalone `body`/`patch` keys return an error instead of being dropped. Docs and tool renames no longer tell callers to pass `no_pipeline: true`. ([#319](https://github.com/tejasghutukade/stageflow/issues/319))
- MCP `write_pipeline` with `mode: create` accepts `pipeline.id` without a top-level `id`, and returns an error when both ids are present but differ. ([#325](https://github.com/tejasghutukade/stageflow/issues/325))

### Changed
- Documented that `io` stays required on hand-written and inline `start_run` pipelines while `write_pipeline` `mode: create` fills `io`, `model`, `entry`, and route `on:` defaults; `stage.invalid_io` points at the YAML catalog docs. ([#324](https://github.com/tejasghutukade/stageflow/issues/324))

## [0.73.52] - 2026-12-28

### Fixed
- A stage that failed after it had already succeeded on attempt 2 or later (a send-back past `max_replays` with `on_max_replays: require_continue`, a rejected send-back (another loop already active), a failed feedback decision, a `fork_choice` that drops the replay source, or a Clone Array that cannot be minted) had its `failed` event filed under attempt 1 and its execution row left `succeeded`. `readRun`, `sf runs show`, MCP `get_run` and `wait_run` and the console then reported the stage and the run `succeeded`, with no `failed_stage_id` or `failed_reason`, although the run had failed; a CI `sf run` against a Host reported success. The failure is now recorded on the latest attempt, which is marked `failed`, so readers see the run failed. The current and next engines now agree on a send-back past `max_replays`. ([#316](https://github.com/tejasghutukade/stageflow/issues/316))

## [0.73.51] - 2026-12-23

### Added
- `DELETE /api/projects?project_root=<abs path>` removes the request owner's registration of a project root, under the same trusted-local-client rule as `POST /api/projects` (`403 remove_project_not_allowed`; `404 project_not_registered` when that owner had not registered it; the folder need not still exist). Other owners' registrations stay, and who owns the root's agents, functions and channels is read again from the registrations left: a shared catalog root with one registrant left becomes that owner's, and a root nobody registers any more is a directory no owner registered. Files on disk, runs and stored history are not touched. See [Embedding a Host: Agents of several owners](docs/embedding-a-host.md#agents-of-several-owners).
- `RunStore.removeProject(owner, absPath)`: removes one owner's registration and returns whether one was removed: the one stored under exactly that path when there is one, else every one whose folder now resolves to the same place (`registrationsToRemove`, exported from `stageflow/kernel`), so a folder replaced by a symlink is removed by its listed path and never takes another registration with it. This is a breaking change for `RunStore` implementations outside Core, which must add it; `defineRunStoreConformance` checks it.
- `STAGEFLOW_CONSOLE_PORTS` names the loopback ports a browser opens the console on when they differ from the Host's listen port, such as a container's published port. Both `localhost` and `127.0.0.1` of each become console origins of the live-HTML shell (`frame-ancestors` and its allowed parents), without changing public links as `STAGEFLOW_PUBLIC_URL` would. Before, live HTML behind a published port other than the listen port could not be shown. See [Live HTML artifacts: the sandbox origin](docs/artifacts.md#live-html-sandbox).

### Fixed
- A registered project root whose folder this Host cannot read (deleted, or never on this machine) was listed as available in `GET /api/catalog/roots`, so the console could pick it as its default project and show no tasks. It is now `available: false` with `unavailable_reason: "This folder is not on this Host"`, and the console never chooses it.
- A Host started with `createHost({ env })` now reads the sandbox listener's settings (`STAGEFLOW_SANDBOX_PORT`, `STAGEFLOW_IN_DOCKER`, `STAGEFLOW_SANDBOX_PUBLIC_ORIGIN` and the rest) from that `env`, as it already did for control tokens and allowed hosts; it read them from the process environment.
- The console called `/api/providers/detect` and every provider's `/api/providers/<id>/auth` on each page load before it knew what the Host offers, so on a Host with `provider_setup` off each of them answered `403` and filled the browser console with errors. The rail's provider summary, Settings and the connect page now wait for `/api/host-info` and call no provider-setup route when `provider_setup` is off.
- The console's control-token prompt told every user to read `~/.stageflow/control-token` or run `docker exec <container> cat /data/control-token`, also on a Host whose token comes from `STAGEFLOW_CONTROL_TOKEN` or from `createHost({ controlTokens })`. It now shows a file only when `/api/auth-hint` names one, says "Ask the operator of this Host for its control token." when the token is not in a file, and keeps the data-directory note, after that line, only when the Host says neither. `/api/auth-hint` now tells any caller, not only a loopback one, that the token is not in a file (`source: "env"`), never the path; a Host started with `createHost({ controlTokens })` answers `source: "operator"`, and one started with `createHost({ env })` reads that `env` for the hint.
- The runs list's Tokens column was always `—`. A run summary now carries `total_tokens`, every input, output, cache read and cache write token its stages' usage counts (omitted when no stage reported usage), built by `projectRunSummary` like `total_cost_usd`; `listRuns`, `readRun`, `GET /api/runs`, `sf runs list --json`, `sf runs show --json` and MCP `get_run` include it, and the list shows it. `defineRunStoreConformance` checks it: a `RunStore` outside Core that builds its summaries with `projectRunSummary` from `stageflow/kernel` gets it, one that builds its own must add it (a new required behaviour for `RunStore` implementations).
- An agent with `memories:` was offered the six memory tools (`read_memory`, `replace_memory`, `add_memory_card`, `update_memory_card`, `read_memory_card`, `search_memory_cards`), but every call was refused with "Tool read_memory is not granted to this agent." (#315). Attaching a memory now grants them in the console, MCP `agent_chat`, schedules, allow-list channels and evals, and `approvals.ask_first` can name them. Agents without `memories` are still refused. Anonymous visitors on a public link never get them, even with `web_chat.public_tools: true`, and their sessions no longer get the memory prompt; saving such an agent warns `agent.public_tools_identity_only` naming the memory tools, and a sub-agent with memories is withheld from visitors. Evals rate `read_memory`, `read_memory_card` and `search_memory_cards` as read and the other three as write, so a `read_only` eval stubs the writes.
- An agent that manages agents (`save_agent`, `set_agent_enabled`) may now attach only memories it holds itself, compared by id: an agent attached to `notes` cannot create or enable an agent attached to `refunds`, and an agent with no memories cannot attach any (`... would grant tools this agent does not hold: memory refunds.`).

## [0.73.50] - 2026-12-22

### Fixed
- On a Host with `provider_setup` switched off (`STAGEFLOW_DISABLED_CAPABILITIES=provider_setup`, as on a Host whose model access is injected), the console's Start a run dialog listed no tasks or pipelines, showed "Provider checking…" forever and kept **Start run** disabled: it asked `GET /api/providers/detect`, which such a Host refuses with `403`, and needed providers connected in the console even though the Host supplies every model. The dialog now reads the Host's capabilities first and, with `provider_setup` off, counts the provider check as met ("Provider: set up by the Host") without calling any provider-setup route; the console's start-up provider check does the same. If the Host's capabilities cannot be read, a `403 capability_disabled` from `/api/providers/detect` counts the same way. On any Host, tasks and pipelines now load even when the provider check fails, which shows as "not ready" with its reason.

## [0.73.49] - 2026-12-22

### Security
- Agent Author sessions and drafts (`/api/agent-author`) were one list for every owner: any owner could list, read, change and delete another owner's drafts. They are now kept per owner: the local owner's under `$STAGEFLOW_HOME/agents/author-sessions`, as before, any other owner's under `$STAGEFLOW_HOME/owners/<digest>/agents/author-sessions`, and an open Agent Author session is reached only by its owner. On an embedded Host whose Host owner is not the local owner, drafts made before this change stay with the local owner.
- On an embedded Host serving several owners, the Host owner's default agent root was shared by every owner: another owner could list and read the agents in it, instructions included, and archiving one deleted its file. Registering a root to run pipelines stays open to every owner, but a project root's agent, function and catalog channel files now belong to one owner at most: the Host owner's default root and the workspace catalog to the Host owner, a root exactly one owner registered to that owner, and a root several owners registered to nobody (a shared catalog, whose pipelines run for each of them and whose functions run read-only under the running owner). A request of another owner that names no `project_root` (`/api/agents`, `/api/functions`, `/api/channels`, the MCP agent, function, `publish_channel` and `validate` tools, the agent toolkit and the Guide) is refused with `400 project_root_required`; naming a root the owner does not own (another owner's, a shared catalog, the workspace) is `400 project_root_not_owned`. The agent and function services refuse such a root themselves (`agent.not_found`, `function.not_found`), so its files are never read into, written for or deleted by the wrong owner. Agent schedules and public web chat leave out roots their owner does not own, including roots `createHost({ agentRoots })` lists. Registering a root another owner registered alone makes it a shared catalog, and that owner's agents and functions there stop syncing. A plain local Host is unchanged. See [Embedding a Host: Agents of several owners](docs/embedding-a-host.md#agents-of-several-owners).
- Web chat links are claimed across the Host, and the first claim wins. Before, an owner could take another owner's public chat link down by giving an agent the same slug. Creating or saving an agent with a link another agent holds is `422 agent.invalid` with the issue `web_chat.slug_taken`, which never says who holds it. An agent file that names such a link is kept with the issue, its link is not served, and the rest of its root syncs. A link stays claimed while its agent is switched off or archived, and rotating it gives it up. SQLite migration 047 claims every existing link for the agent that carried it first.
- Memories were shared by every owner (#285). Each owner now has its own: the local owner's stay under `$STAGEFLOW_HOME/memories/<id>`, any other owner's are under `$STAGEFLOW_HOME/memories/.owners/<owner id>/<id>`. Memory routes, MCP tools, stage memory and agent memory attach act for the owner of the request or run. On an embedded Host whose Host owner is not the local owner, memories made before this change stay with the local owner.
- Saved browser logins (`/api/browser/profiles`) were the Host owner's for every request (#286). They are now the request owner's, the scope its stages already use.
- Trigger secrets set through `POST /api/triggers` and `PUT /api/triggers/<id>` were kept in the Host owner's scope for every owner, so two owners' triggers with the same id shared one secret. They are now the request owner's, and a webhook checks its signature against the secret of the owner of the trigger's root.

### Fixed
- With `SF_ENGINE=next`, abandoning a running stage (`POST /api/runs/<id>/stages/<stage>/abandon`) now stops its session at once, as cancelling the run does, and an outcome that still arrives for that attempt is dropped (#287). Before, the stage's model call ran on and was paid for, and the run's events logged `AttemptSucceeded` after `StageAbandoned`. Cancelling a next-engine run now stops its running sessions the same way. `runEngine` takes an optional `nudge` so an operator action wakes a loop that is waiting on running attempts.
- A Host started with an injected run store indexes the artifacts a stage's success envelope declares (#283). Only the SQLite store did, inside `writeEnvelope`, so on any other store a run's deliverables never reached the Artifacts list or search, and the indexed-artifact expiry rule never applied. The Host now indexes them for any store that is not SQLite (`withDeclaredArtifactIndex`). `stageflow/kernel` exports `indexDeclaredDeliverables` and `withDeclaredArtifactIndex` for a store used without the Host.
- The operator agent, Workshop and Guide marked a turn whose model call was refused or failed as answered, with no reply. Pi's `prompt()` returns normally when a call ends with `stopReason: "error"`; the turn now fails with `The model call failed: <reason>`, as a project agent's turn has since #290. A later message that succeeds (a Pi retry) still keeps the turn.
- A project agent whose `model.id` the Host's model access does not resolve now fails with its own code, `agent.model_not_found` (422), with the same `{ path: "model.id", code: "model_not_found" }` issue; it was `agent.backend_unavailable` (400). A failed turn now keeps its reason beside its code (`AgentTurn.errorMessage`, SQLite migration 048), such as the provider's refusal. `agent.model_not_found` is added to the telemetry registry and `infra/telemetry-relay/src/allowlist.json`; the relay needs a redeploy before it accepts the new code.
- The retention sweep pruned inbound events (webhook and agent delivery dedupe) only when the run store was SQLite. It now prunes an injected `stores.inboundEvents` too, through `InboundEventStore.prune`, for every owner that has a run or a registered project.
- On an embedded Host serving several owners, consumer identity and A2A were the Host owner's only: another owner's authenticated web chat and authenticated channel agents answered `503 identity.setup_required`, and `/api/a2a` managed the Host owner's endpoint and caller secrets for everyone. Host-managed consumer identity is now kept per owner (`/api/identity/setup` and `/api/identity/` act for the request's owner; another owner's settings and database are under `$STAGEFLOW_HOME/owners/<digest>/identity/`), and an owner's agents use that owner's identity. Each owner other than the Host owner has its own A2A endpoint at `/a2a-owners/<digest>/` (agent card, `/a2a`, contracts, artifacts) from `$STAGEFLOW_HOME/owners/<digest>/a2a.yaml`, with its callers' token digests in its own secrets; `/api/a2a` manages the request owner's endpoint, and a call to an owner's endpoint runs as that owner without calling `resolveOwner`. The Host owner's identity, A2A endpoint and URLs are unchanged. See [Embedding a Host: Consumer identity and A2A of several owners](docs/embedding-a-host.md#consumer-identity-and-a2a-of-several-owners).
- On an embedded Host serving several owners, channel connections, their secrets, agent webhooks, listeners and reply delivery were the Host owner's for everyone: another owner's agents could not answer on channels, and its stages sent with the Host owner's connections. Each owner now has its own connections and secrets. The local owner keeps today's `connections.yaml` and its `env:` references; every other owner has `$STAGEFLOW_HOME/owners/<digest of the owner id>/connections.yaml` for all its projects, with `env:` references that never resolve, so no owner can send with the Host's own tokens. `/api/connections` acts for the request owner, and a stage's channels, validation and preflight read the run owner's connections. Each owner's agents answer on that owner's connections over the roots it owns; another owner's agent webhooks are at `POST /api/agent-inbound/<key>/<connection id>` (`inboundPath` on `GET /api/agents/<id>/channel`), and agent webhooks no longer call `resolveOwner`. Authenticated channel agents use their owner's consumer identity. On a plain local Host, agents in registered project roots now answer on channels too, as agent schedules already did. See [Embedding a Host: Channels of several owners](docs/embedding-a-host.md#channels-of-several-owners).
- On an embedded Host serving several owners, schedule, GitHub poll and email triggers fired only from the Host owner's roots, so another owner's never fired. The Host now runs one source of each kind per owner that owns a root, reading only the roots that owner owns, with its timers and trigger state in that owner's scope, and each fire starts the run as that owner. A webhook fires as the owner of the trigger's root, whoever the request names. A trigger in a shared catalog root (several owners registered it) is fired only by hand, as the owner that fires it, and a webhook into it answers `404`. The Host's own trigger sources no longer call `resolveOwner` with `surface: "trigger"`; it is still called for a fire whose source names no owner. A plain local Host is unchanged. See [Embedding a Host: Triggers of several owners](docs/embedding-a-host.md#triggers-of-several-owners).
- An owner's agents pin and call that owner's functions, and a run's stages pin a shared catalog's functions in the running owner's store. The agent host acted for the Host owner, so another owner's agent with function tools pinned the Host owner's functions or failed to open a session.

### Added
- `stageflow/host`: `createHost({ stores: { memories } })` keeps memories in a `MemoryStorePort` (#285). The console, `/mcp`, catalog and draft validation, a run's stages and agent sessions all read and write it, each for its own owner, so a Host started with injected stores keeps no memory on its local disk and two Hosts on the same stores see the same memories. Without it, memories stay in the folders under `$STAGEFLOW_HOME/memories`, unchanged. `stageflow/kernel` exports `MemoryStorePort`, `InMemoryMemoryStore` and `createFileMemoryStore`; `stageflow/conformance` exports `defineMemoryStoreConformance`.
- `ModelAccess`: `OpenModelRuntimeInput.attribution` (`ModelAttribution`: `runId`, `sessionId`, `attemptId`) says which run, stage attempt or agent session a model runtime serves, for a `modelAccess` that records usage (#272). Stage attempts pass `{ runId, attemptId }`, agent turns `{ sessionId }`; the catalog, provider sign-in and judge price lookups leave it out. `SessionStepInput` takes the same field. It never changes behaviour; `LocalModelAccess` ignores it. `stageflow/kernel` exports `ModelAttribution`.
- `AgentTurn.errorMessage` and `TurnFinishPatch.errorMessage`: a failed turn's reason. A new required behaviour for `AgentStorePort` implementations outside Core (they must keep it and read it back); `defineAgentStoreConformance` checks it.
- `stageflow/host`: `createHost({ functionDefinitions: "store" })` makes the current revision in `stores.run.functions` each function's definition. The Host writes every owned root's `functions/` files from the store at start, when a root is registered and on every function sync (restoring missing files, replacing hand edits and second-format files, removing deleted functions), so a Host that starts on a fresh disk keeps every function and every reader of `functions/` sees the store. A file for an id the store has never had is imported once. The root must be writable, not durable. The default, `"files"`, is unchanged. See [Embedding a Host: Where function definitions live](docs/embedding-a-host.md#where-function-definitions-live).
- `stageflow/host`: `createHost({ stores: { identity: { store, settings } } })` keeps managed consumer identity's database (`IdentityStorePort`) and every owner's settings (`IdentitySettingsStore`) in injected stores instead of a SQLite file and `settings.json` under `$STAGEFLOW_HOME`. The Host reads every owner's settings at start, so identity is on from the first request after a restart, and `/api/identity/setup` changes answer once they are saved. `IdentitySettingsStore` is a new optional store interface: `defineIdentitySettingsStoreConformance` checks one, and `MemoryIdentitySettingsStore` implements it. `stageflow/kernel` now exports `MemoryIdentityStore`, `MemoryIdentitySettingsStore`, `MemoryAuthorSessionStore` and their types. The order API credential and signing key stay in the Host's secret files.
- `stageflow/host`: `createHost({ stores: { authorSessions } })` keeps Agent Author sessions and drafts in an `AuthorSessionStorePort` instead of files under `$STAGEFLOW_HOME`. This is a new optional store interface: `defineAuthorSessionStoreConformance` (in `stageflow/conformance`) checks an implementation, and `MemoryAuthorSessionStore` and `createFileAuthorSessionStore` implement it. `createAgentAuthorChat({ store, owner })` takes one. `sf archive` now includes `agents/author-sessions/`.
- A Host with an injected agent store (`stores.agents`) no longer writes Pi session transcripts under `$STAGEFLOW_HOME/agents/pi-sessions`. They were never read back: a session is rebuilt from the stored messages. A Host on its own SQLite store keeps them, as before (`PiRuntimeOptions.sessionFiles`).
- `stageflow/host`: `createHost({ agentDefinitions: "store" })` makes the current revision in `stores.agents` each agent's definition. Creating, saving, enabling, restoring and archiving an agent write only the store, a missing or edited agent file changes nothing, and a file for an agent the store has never had is imported once. A Host that starts again on a fresh disk keeps every agent; before, a sync archived every agent whose file was gone. Artifact bindings and the in-use check before deleting a function read the stored definition. The default, `"files"`, is unchanged. See [Embedding a Host: Where agent definitions live](docs/embedding-a-host.md#where-agent-definitions-live).
- `browser_sessions` can be switched off with `STAGEFLOW_DISABLED_CAPABILITIES=browser_sessions` (#286): it is reported `disabled_by_host`, `/api/browser/profiles` answers `403 capability_disabled`, and a stage with `browser:` fails validation and launch with `stage.capability_unavailable`.
- `stageflow/host`: `createHost({ defaultProjectRoot })` names the project root an owner other than the Host owner gets when a request names none. It is created if missing and registered for that owner on first use; a root another owner registered is refused (`project_root_not_owned`).
- `stageflow/host`: `createHost({ webChat: { generatedSlugsOnly: true } })`, or `STAGEFLOW_WEB_CHAT_GENERATED_SLUGS=1`, makes the Host mint every web chat link: a chosen `web_chat.slug` that is not the agent's current link is refused with `web_chat.slug_not_generated`, and `slug: ""` still rotates it.
- The local secret store keeps the channel and identity secrets of an owner other than the local owner under `$STAGEFLOW_CREDENTIAL_HOME/owners/<digest of the owner id>/`, instead of refusing them; MCP secrets and the Cursor key are still refused for any other owner. `defineSecretSourceConformance` now accepts a source that keeps another owner's secrets apart, as well as one that refuses that owner.
- `createAgentHostContext({ consumerAuthorizationSource })` now takes the owner: `(owner) => ConsumerAuthorization | undefined`. `StageflowHostBootstrap.consumerIdentity` is an `OwnerConsumerIdentities` (`forOwner(owner)`, `current(owner)`), and `StageflowHostBootstrap.a2aEndpoints` serves and manages every owner's A2A endpoint. `loadPublicationRegistry` and `createA2aHost` take a base path below the public origin.
- `AgentHostContext.communications` replaces `inbound`, `delivery` and `channelListeners`: every owner's agent webhooks, listeners and reply delivery. `RunManager` and `StageProcessLauncher` take `channelHost(owner)`, and `ChannelHost.ownerWide` marks a host that serves its owner in every project.
- `TriggerFireEvent.owner`: the owner a trigger source fires for. `ScheduleSource`, `GithubPollSource` and `EmailSource` take `ownsRoot` to leave out roots that are not their owner's, and `ChannelSecretStore` takes a function naming the owner on each call.
- `AgentStorePort.claimWebChatSlug(claim)`, `getWebChatSlugClaim(slug)` and `releaseWebChatSlug(owner, projectKey, agentId, slug)`: Host-wide web chat link claims. These are new required methods, a breaking change for `AgentStorePort` implementations outside Core; `defineAgentStoreConformance` checks them. `MemoryAgentStore` and the SQLite store implement them. A store without stored claims for existing links gets them claimed lazily by the public chat index, for a link one agent alone carries.

## [0.73.48] - 2026-12-20

### Fixed
- A Host serving several owners runs agent schedules and answers public web chat for every owner's registered project roots, not only the Host owner's default agent root. Each (owner, root) gets its own reconcile timer and agent timers in that owner's scope, and a schedule fire opens its `source: schedule` session in the agent's owner and root. Roots registered after start are picked up on the next reconcile tick. A public web chat slug is looked up across every owner's roots through a slug index rebuilt at most once a second (and after the Host saves an agent definition), and the request runs in the owner scope and root of the agent the slug names; `/api/public/chat/` no longer calls `resolveOwner`. A slug two roots both carry answers `404 web_chat.unavailable`, and an agent keeps its link while switched off or archived, so another owner's copy cannot take it over. A root that cannot be read keeps its last links; one never read blocks other owners' links until it is read. A root list that cannot be read serves the last index. A separate Host-owner timer (`trigger.reconcile:agent_schedule_roots`) re-reads the root list every tick, so a list empty at start, or a root whose timers could not be set, is picked up later. Owners serving the same directory each sync it. A plain local Host with one root is unchanged. See [Embedding a Host: Agents of several owners](docs/embedding-a-host.md#agents-of-several-owners).

### Added
- `stageflow/host`: `createHost({ agentRoots })` gives the (owner, project root) list agent schedules and public web chat serve, in place of the default (the Host owner's default agent root, then every owner's registered projects).
- `RunStore.listRegisteredProjectsAllOwners()`: every owner's registered project roots as `OwnedRow<string>`. This is a new required method, a breaking change for `RunStore` implementations outside Core; `defineRunStoreConformance` checks it. `MemoryRunStore` and the SQLite store implement it.

## [0.73.47] - 2026-12-20

### Fixed
- Agent sessions, the operator agent, Workshop and Guide use the model they ask for again. Since 0.73.28 a session opened without an `onResolvedModel` callback (every caller except stages) kept Pi's default model for the provider, so the first model call could go to a model the agent never named. A model id that does not resolve fails the session with `model_not_found` instead, and a model whose provider has no credentials fails it with `No API key for <provider>/<model>` rather than answering from another provider's model.
- A Host started with injected model access (`createHost({ modelAccess })`) runs agent turns without an `auth.json` under `$STAGEFLOW_CREDENTIAL_HOME`; the Host's `modelAccess` owns credentials. A Host on the local model access still requires it. See [Embedding a Host: Project agents](docs/embedding-a-host.md#project-agents).
- An agent turn whose model call is refused or fails is recorded `failed` and answered with `agent.backend_unavailable` and the reason, instead of `succeeded` with no reply.

## [0.73.46] - 2026-12-20

### Added
- `stageflow/host`: `createHost({ stores: { agents } })` takes an `AgentStorePort`. A Host started with injected stores serves project agents from it whether or not `stores.run` is SQLite: every `/api/agents` route, agent chat, public web chat and `POST /api/agent-inbound/<id>`. Agent schedules run on `stores.timers`, inbound agent messages and deliveries are deduplicated in `stores.inboundEvents`, and channel publishing and agent-owned artifact publishes check the agent in the same store. Without it, an injected Host whose run store is not SQLite still has no agents (`503 agent.store_unavailable`). `sf ui` is unchanged.

### Fixed
- On a Host with `resolveOwner`, an agent's `publish_artifact`, the artifacts its chat actions and public web chat read, and the session artifacts an archive purges now belong to the request's owner, not the Host owner. Before, another owner's agent could not publish (`Agent was not found in this project`), or published into the Host owner's artifacts. See [Embedding a Host: Project agents](docs/embedding-a-host.md#project-agents).

## [0.73.45] - 2026-12-19

### Added
- `stageflow/kernel` exports the indexed artifact expiry rule: `indexedExpiresAt`, `stampIndexedExpiresAt`, `retentionWindowsFromEnv`, `DEFAULT_RETENTION_WINDOWS` and the `RetentionWindows` and `StatusRetentionWindow` types, so a `RunStore` built outside Core stamps the same `expires_at` on a finished run's indexed artifacts. `MemoryRunStore` and the SQLite store use the same functions; no behaviour change. See [Kernel interfaces: Stamp indexed artifact expiry](docs/kernel-interfaces.md#stamp-indexed-artifact-expiry).

## [0.73.44] - 2026-12-19

### Fixed
- `sf runs list`, `show`, `verify`, `waiting` and `wait` read through the running Host's API when one answers on the configured port, so they work against a Host on injected stores instead of failing with `store_schema_migration_required: database file is missing`. With no Host they still read `state.db` as before.
- `sf artifact publish` publishes through the running Host (`POST /api/artifacts`) when one answers, so the artifact lands in the Host's stores, not in a local `state.db`. With no Host it still publishes locally.
- `sf run --json --include stages` and `sf runs show --json` keep each stage's `published_artifacts` when the run was read from the Host.
- A Host that refuses the CLI's request (for example a missing or wrong control token) is reported as an error, with exit `1`; the CLI does not fall back to local files. `sf artifact publish --json` gives code `artifact.host_refused`.
- Those commands treat what answers on the Host port the way `sf run` does: a Host of another home, an older Host or another process is refused with exit `1`, and only an empty port means the local store. Their Host reads time out after 30 seconds instead of waiting on a stalled Host. A relative `sf runs list --pipeline` path is resolved against the current directory before it is sent to the Host.

### Added
- `GET /api/waiting` (`?run=<runId>`, `?project_root=`): the waiting gates on the caller's runs, the same list as MCP `list_waiting` and `sf runs waiting`.

## [0.73.43] - 2026-12-18

### Fixed
- `SF_ENGINE=next`: a Pi stage whose Host stopped while the stage was in a model turn no longer fails with `stage session has no open tool call for resume` when a new Host picks the run up. The same attempt retries the interrupted turn from the last complete message in its session, or starts again when the session holds no messages, and the run continues with no operator action. A missing, corrupt or unreadable session file still fails the stage.
- `SF_ENGINE=next`: a Pi stage whose Host stopped during a tool call no longer waits forever when a new Host picks it up. The open call gets an error result saying the Host restarted before it finished, and the turn goes on. An open `ask_operator` call still waits for its answer. The current engine still marks such a stage `interrupted` and waits for a resume. See [Engine events: Opting in](docs/engine-events.md#opting-in).

### Added
- Stage event `turn_retried_after_restart` (`from`: `last_message`, `tool_call` or `start`), so the run history shows the retry. The console labels it.

## [0.73.42] - 2026-12-18

### Added
- `createHost({ stores: { artifacts } })`: an `ArtifactStorePort` for the Host's artifact rows. The Host builds one artifact store at start and every artifact path uses it: the artifact API (list, publish, versions, content, delete, refresh, query, origin approvals), the MCP artifact tools, run detail, the agent host, the Guide's saved cards, stage publishing and indexing, session artifact expiry and the store health report. Content still goes to `blobs`. See [Embedding a Host](docs/embedding-a-host.md#options).
- `RunStore.setArtifactStore` (optional): the Host gives the run store its artifact store, so run expiry and `markIndexedArtifactsExpired` reach the artifact rows the Host serves. `MemoryRunStore` implements it; without it its artifact index methods still do nothing. `defineRunStoreConformance` checks it for stores that implement it.

### Fixed
- A Host with an injected `stores.run` that is not SQLite no longer answers every artifact request with `artifact.store_unavailable`. With no `stores.artifacts` it keeps artifacts in memory and logs `artifact.store_memory` once at start, because they do not survive a restart.

### Changed
- **Breaking for callers of the artifact refresh and query services:** `ArtifactRefresh.refreshArtifact`, `ArtifactRefresh.recoverRefreshingArtifacts`, `BindingQuery.queryBinding` and `recoverRefreshingArtifacts` take an `ArtifactStorePort` as their first argument instead of a SQLite handle. `ArtifactHostServices` gains an optional `store`, and `createArtifactHostServices` takes one.

## [0.73.41] - 2026-12-18

### Fixed
- `createHost({ modelAccess })`: Pi stages make their model calls through the injected `ModelAccess` too, including a stage that waited for an answer and then continues. Before, the default stage port opened the local credentials, so a stage on a provider with no local key failed with `No API key for <model>`. The default stage port is now always Pi: Claude and `cursor/...` stages run in the stage worker whatever the manifest selects, and before, a manifest `agent: claude` made the Host run a pipeline's `agent: pi` stages on the Claude adapter and local credentials.

### Added
- `stageflow/host` exports `createPiStagePort`, which takes an optional `{ modelAccess }`, for embedders that pass their own `agent`.

### Changed
- **Breaking for embedders on the stage worker:** a Host given any injected store, `blobs` or `modelAccess` no longer runs stages in the stage worker, which opens the local SQLite store and credentials. `createHost` throws `CreateHostError` when `STAGEFLOW_STAGE_EXECUTION=process` is set, and while such a Host runs, `agent_backend:claude` and `model_provider:cursor` are reported unavailable (`not_configured`), so Claude and Cursor stages fail validation and launch with `stage.capability_unavailable`, with a message that names the stage worker. This applies to every Host in the process while such a Host runs. See [Embedding a Host](docs/embedding-a-host.md#the-stage-worker).
- `reconstructStageSessionForAnswer` takes its `ModelAccess` as a required argument.

## [0.73.40] - 2026-12-18

### Changed
- Internal: A2A storage behind an async, owner-scoped `A2aStorePort`; no behaviour change. **Breaking for other `RunStore` implementations:** `RunStore` gains `a2a`, the A2A tasks, contexts, message tombstones and artifact rows; every method takes the owner first. `stageflow/kernel` adds `A2aStorePort` and `MemoryA2aStore`; `stageflow/conformance` adds `defineA2aStoreConformance`. The Host resolves each A2A caller's owner and keeps its tasks under it.
- **Breaking for `createHost({ blobs })` providers:** A2A artifact content is written through the Host's `BlobStore` too, under the `a2a-artifacts` namespace, and each artifact row keeps its blob key. A supplied `BlobStore` must accept `a2a-artifacts` keys as well as `artifacts`; one that refuses them fails every A2A task that returns an artifact. Without `createHost({ blobs })` the content stays in `$STAGEFLOW_HOME/a2a-artifacts`, where backups, archives and disk usage already look. Artifacts frozen before this release are read from the file their row names; nothing moves them. Deleting or expiring a task deletes its content, and content written for a task that then fails to finish is removed again.
- A2A now works on any run store, so a Host embedded with a non-SQLite `stores.run` serves A2A too.
- Migration 046 records `owner_scope` on the four `a2a_*` tables (existing rows are the local owner), keys contexts, tasks, submission keys and message ids per owner, and adds `a2a_artifacts.blob_key`. It also adds the run_stage task columns the A2A store used to add when it opened. Earlier releases cannot open a migrated store: if you may roll back, copy `$STAGEFLOW_HOME/state.db` (with its `-wal` and `-shm` files) before upgrading.

## [0.73.39] - 2026-12-15

### Added
- `stageflow/kernel` exports the artifact rules, so an `ArtifactStorePort` outside Core can call them instead of copying Core code. Live snapshots: `reconcileLiveSnapshots` (which snapshots a new version keeps, and its live status), `liveRefreshState`, `successfulSnapshots`, `pairKey`, `argsHash` and `loadStoredLiveBindings`. Projects: `storedProjectMatches`. Owner rules, as functions rather than SQL: `artifactOwnerMatches`, `ownerSubstringMatches`, `ownerSubstringText`, `ownerSearchText`, `artifactOwnerKey`, `ownerFromRow` and `ownerColumns`. Search terms: `artifactSearchTerms` and its limits. The kernel also exports the `ArtifactRow`, `ArtifactOwner` and `LiveBinding` types. See [Kernel interfaces](docs/kernel-interfaces.md#build-an-artifact-store).
- `ArtifactStorePort.search` documents its contract: which terms must match, in which fields, the last term as a prefix, and ranking left to the store. `defineArtifactStoreConformance` checks it, and also checks `listIndexedRepairBatch`.

### Changed
- **Breaking for other `ArtifactStorePort` implementations:** `listIndexedRepairBatch` returns available indexed rows of every run and no longer reads the run table. `IndexedRepairRow.joined_run_id` is gone, and `source_run_id` is empty for a row that has no run. The retention sweep reads each run's status from the `RunStore` (`readRunIdentity`), skips rows of runs still going, and expires rows whose run is gone, as before. `MemoryArtifactStoreOptions.runStatus` is gone.
- `ArtifactStoreHarness.seed` and `markEvalSession` may return a promise, and `defineArtifactStoreConformance` awaits them, so a store whose writes are async can seed before the suite reads.
- Internal: `MemoryArtifactStore` and the SQLite artifact store reconcile live snapshots with the same exported function; no behaviour change.
- The SQLite run store keeps a separate indexed-artifact repair cursor for each owner. Before, one cursor was shared, so an owner with a short page reset it for every owner, and an owner whose first page held only rows that could not be repaired yet never got past that page.

## [0.73.38] - 2026-12-15

### Changed
- **Breaking for other `RunStore` implementations:** every `RunStore` method that reads or writes an owner's rows takes that owner first: the run, stage, attempt, envelope, event, verification, feedback-loop, replay and fork-generation methods (`readRun(owner, runId)`, `appendStageEvent(owner, runId, …)`, …), `getRunBySubmission`, `findRunByDispatchKey`, and the trigger and project methods. `listRuns(owner, filter?)`, `listRunStatRows(owner, filter)`, `listRunOverviewRows(owner, since)`, `listInterruptedStageExecutions(owner)`, `listTriggers(owner)` and `listRegisteredProjects(owner)` return only that owner's rows; `ListRunsFilter.owner` and `ListRunStatsFilter.owner` are gone. A run, trigger or project of another owner reads as missing: a call that fails for a missing run throws `Run not found: <runId>`, and the reads that answer a missing run with nothing do the same for another owner's run. `RunTerminalEvent` carries the run's owner. `createRun` keeps `input.owner`; `getWorkspaceDir` takes no owner. Trigger ids, dispatch keys, submission keys and project paths are unique per owner, so two owners can use the same one. The `stageflow/kernel` helper `buildStageSnapshotFromStore(store, owner, runId, stageId, workspaceDir, options?)` now takes the run's owner after the store. See [Kernel interfaces](docs/kernel-interfaces.md#owner-scope).
- Host sweeps that need every owner use new methods whose names say so: `listRunsAllOwners(filter?)`, `listInterruptedStageExecutionsAllOwners()` (both return `{ owner, row }` items) and `readRunOwnerAllOwners(runId)`. Recovery at Host start, the retention sweep, the archive, the update preflight's waiting-gate count, the health check, and browser session and profile-lock sweeps use them; everything else passes the owner it holds (the request's, the run's, or the Host's for trigger sources).
- `defineRunStoreConformance` checks every call that takes a run id under the wrong owner, the owner-scoped lists and the sweeps.
- Migration 045 keys triggers, trigger adapter state, registered projects and run submissions per owner, adds the owner to trigger fires, and makes run dispatch keys unique per owner. Existing trigger, fire, adapter-state and project rows are the local owner; an existing submission takes its run's owner. Earlier releases cannot open a migrated store: if you may roll back, copy `$STAGEFLOW_HOME/state.db` (with its `-wal` and `-shm` files) before upgrading.
- Internal: stage workers get the run's owner from the Host (`--owner`) instead of reading it from the run; no behaviour change for local runs.

## [0.73.37] - 2026-12-15

### Added
- `stageflow/kernel` exports the run projection, so another `RunStore` builds `RunDetail` and `RunSummary` from its own rows instead of copying Core's logic: `projectRunDetail`, `projectRunSummary`, `orderStageSnapshots`, `projectStageSnapshot` (a stage snapshot from its execution rows, latest-attempt events, envelope and artifact names), `latestStageExecution`, `buildStageSnapshotFromStore` (now takes an optional `listArtifacts` for artifacts not on local disk), `projectFeedbackHistory` (a run's loops, replays, stage passes and fork generations into `feedback_loops` and the active loop), plus `nextFinishedAt`, `newRunId`, `parsePipelineDagSnapshot`, `normalizeCatalogPath` and `normalizeProjectRoot`. It also exports the `RunStore` row and projection types (`RunMeta`, `StageSnapshot`, `StageExecution`, `RunDetail`, `RunSummary`, …). See [Kernel interfaces](docs/kernel-interfaces.md#build-run-detail-and-run-summary).
- `stageflow/kernel` exports `RunSubmissionExistsError` and the `RunSubmission` and `RunSubmissionRecord` types. `defineRunStoreConformance` already required `createRun` to throw that error for a reused submission key, but another store could not import it.
- `defineRunStoreConformance` checks that `readRun` and `listRuns` equal the kernel projection of the store's own rows. A store that builds them another way can fail it.

### Changed
- Internal: `MemoryRunStore` and the SQLite run store build stage snapshots and feedback-loop history with the same exported functions; no behaviour change.

## [0.73.36] - 2026-12-14

### Changed
- Internal: generated UI uses the artifact and function interfaces; no behaviour change. `present_ui` and `save_card` read and publish through `ArtifactStorePort` instead of a database handle, and whether a session's artifacts are hidden (an eval session) is worked out once from `AgentStorePort` when the session opens.

## [0.73.35] - 2026-12-14

### Added
- `stageflow/host`: `createHost({ resolveOwner })` lets one Host serve several owners. The resolver gets each API and `/mcp` request (`{ surface, callerId, request }`), each trigger fire (`{ surface: "trigger", triggerId }`) and, once at start, Host-level work (`{ surface: "system" }`), and returns the owner. A request it refuses (returns `undefined`) gets `401 owner_required`. Runs keep the owner that started them: run lists, waiting gates, run stats and the overview show only the caller's own runs, and every API route under `/api/runs/<id>` and every MCP tool that takes a run id answers "not found" for another owner's run. The default resolver returns the local owner, so `sf ui` and `sf serve` are unchanged. See [Embedding a Host](docs/embedding-a-host.md#several-owners).
- `ListRunsFilter.owner`, `ListRunStatsFilter.owner` and `RunStore.listRunOverviewRows(since, owner?)` keep a list to one owner's runs. `defineRunStoreConformance` checks the `listRuns` filter, so another `RunStore` implementation must support it (a breaking change for other implementations). `RunStore.repairMissingIndexedArtifacts(owner, now, limit?)` now takes the owner first; the run retention sweep calls it for the Host's owner and every owner that has a run (also a breaking change for other implementations).

### Changed
- Artifact code no longer has a Host-wide owner (`HOST_ARTIFACT_OWNER` is removed): it takes the owner from the request or the run it serves.
- An MCP session belongs to the owner that opened it: a request from another owner with that session id gets `Session not found`, and a session hears about changes to its owner's runs only.
- The eval engine's callbacks run each case as the eval run's owner, carried by the eval run token, and do not go through `resolveOwner`.
- Internal: function definitions, revisions, pins and invocation history behind an async, owner-scoped `FunctionStorePort`; no behaviour change. `RunStore` gains a required `functions` property (a breaking change for other `RunStore` implementations). `stageflow/kernel` adds `FunctionStorePort` and `MemoryFunctionStore`; `stageflow/conformance` adds `defineFunctionStoreConformance`. Function rows belong to the owner of the request or run that writes them, as artifacts and evals do. The Host builds one function service and invoker from `RunStore.functions` and hands them to routes, MCP, agents, stage tools and artifact refresh, so function routes and stage function checks also work on an injected run store that is not SQLite. `state.db` migration 044 records `owner_scope` on `function_definitions`, `function_revisions`, `function_pins` and `function_invocations` (existing rows are the local owner) and keys definitions, revisions and pins per owner; earlier releases cannot open a migrated store, so copy `$STAGEFLOW_HOME/state.db` (with its `-wal` and `-shm` files) before upgrading if you may roll back. Pinning a run's or session's functions now writes every pin or none.

### Fixed
- Editing a function after a run pinned an older catalog version of it no longer fails. The pin had stored that version as a new revision, and the next save tried to reuse its number (`UNIQUE constraint failed: function_revisions…`). A save now takes the next number after the highest revision.

## [0.73.34] - 2026-12-14

### Added
- `stageflow/host`: `createHost({ stores, blobs, modelAccess, agent, listen, … })` starts a Host in your own program. It serves what `sf ui` serves (HTTP API, operator console, `/mcp`, control-token and Host-header checks). `stores` takes `run`, `runEvents`, `revisions`, `timers` and `inboundEvents`; `blobs` holds artifact content. Each one left out is today's local implementation, so `sf ui` is unchanged. `close()` stops serving without failing runs in flight, closes a run store the Host opened itself and leaves injected stores open; a Host started later on the same stores resumes them. `env` also supplies the control token, allowed hosts and public URL. Hosts in one process must agree on `blobs`: one that differs from a running Host's, including leaving it out, throws `CreateHostError`. Option names are semver-stable. See [Embedding a Host](docs/embedding-a-host.md).
- `MemoryRunEventStore` takes `{ runs }`, for example a `MemoryRunStore`, so it knows which runs exist without `registerRun`. `MemoryRunStore.ownerOf(runId)` answers it.

### Changed
- The next engine (`SF_ENGINE=next`) no longer requires the SQLite run store: it uses the `RunEventStore` the Host was given, else the run store's own log, and projects into the injected `RunStore`.
- With an injected run store that is not SQLite, email trigger rules are kept in memory instead of `<project>/.stageflow/email-triggers.db`.
- A Host with an injected run store no longer reclaims browser profile locks or closes leftover browser sessions at start. Those are shared by every Host on the machine, and judging them against the injected store closed a local Host's live sessions. A Host on the local run store still does both.

## [0.73.33] - 2026-12-14

### Added
- `STAGEFLOW_ENGINE_SHADOW=1` follows each new run with the next engine without acting. It logs whether the engines agree and writes `engine-shadow.json` in the run workspace. Off by default. A Host restart drops the shadow for that run (`incomplete`) and the real run continues.

### Changed
- Internal: eval storage behind an async, owner-scoped `EvalStorePort`; no behaviour change. The eval methods move off `RunStore` to `RunStore.evals` (a breaking change for other `RunStore` implementations), and every method takes the owner first. `stageflow/kernel` adds `EvalStorePort` and `MemoryEvalStore`; `stageflow/conformance` adds `defineEvalStoreConformance`. `state.db` migration 043 records `owner_scope` on every `eval_*` table (existing rows are the local owner) and keys run numbers, grader versions and failure types per owner; earlier releases cannot open a migrated store, so copy `$STAGEFLOW_HOME/state.db` (with its `-wal` and `-shm` files) before upgrading if you may roll back. Host start recovers interrupted eval runs of every owner, not only the local one.

### Fixed
- `stageflow/kernel`, `stageflow/conformance` and `stageflow` can be imported by another program without `OPENUI_TELEMETRY_DISABLED=1` set first. Loading `@openuidev/lang-core` used to throw `Refusing to load @openuidev/lang-core` unless the CLI or the Host had set it; Stageflow now sets OpenUI's opt-out itself just before lang-core loads. `stageflow/kernel` and `stageflow/conformance` leave `DO_NOT_TRACK` as it is.

## [0.73.32] - 2026-12-14

### Changed
- Internal: consumer identity store behind an async `IdentityStorePort`; no behaviour change. Callers await the port. `ConsumerIdentityStore` stays exported, deprecated, and its methods now return Promises (a breaking signature change of that deprecated export); `onChange` now returns `Promise<() => void>`, and `closeAsync()` stays as an alias of `close()`. `ConsumerAuthorization` methods that read or write identity also return Promises. Identity tables record `owner_scope` in `identity/consumer-identity.db` (identity schema version 2). The first start upgrades that file in one transaction, so an interrupted upgrade leaves it as it was; earlier releases cannot open an upgraded file, so back it up before upgrading if you may roll back.

### Fixed
- Consumer identity: a channel sender whose grant an operator revokes while their message is being admitted no longer gets a new grant.
- Consumer identity: an expired channel session that an unused step-up link still pointed at no longer makes the next session in that workspace fail with a foreign key error.

## [0.73.31] - 2026-12-14

### Added
- `stageflow/conformance`: `defineRunStoreConformance`, a suite for `RunStore` covering runs, stages and attempts, gates, run lists, feedback loops, fork generations, triggers, delete and retention. It pins behaviour `SqliteRunStore` had left implicit (default status, `finished_at` stamping, list order, byte-order id sorting, one run per dispatch key, envelope fallback); the eval methods are not covered yet. `stageflow/kernel` adds `MemoryRunStore`, an in-memory implementation for tests. No change to `SqliteRunStore`.

## [0.73.30] - 2026-12-14

### Added
- Channels: a named pointer, such as `stable`, to a stored pipeline or agent revision. `latest` is reserved and stays the default: a pipeline compiles from its files when a run starts. Triggers (`*.trigger.yaml`) and email trigger rules take an optional `revision:` (a pipeline hash) or `channel:`. Each fire runs that stored revision instead of the files, and the run records the hash. Setting both is `trigger.revision_conflict`. A revision that isn't stored fails the fire with `trigger.revision_not_found`, recorded in the trigger's fire history with no run. See [Revisions and channels](docs/yaml-catalog.md#revisions-and-channels).
- `sf publish <pipeline-file|agent-id> --channel <name> [--revision <hash|n>] [--json]` points a channel at a revision. Without `--revision`, it compiles and stores the pipeline's current files, or reads the agent's file and uses its current revision; an agent file with an invalid edit is refused with `agent.invalid`. The same service backs `POST /api/channels`, `GET /api/channels?target=…` and the MCP tool `publish_channel` (toolset `triggers`).
- Agent entry points can pin an agent revision: `schedule`, `web_chat` and `channel` in `*.agent.yaml` take `revision:` (a number) or `channel:`. New sessions from that entry point open on it; console, CLI, MCP and eval sessions still take the current revision. An unpublished channel fails the session with `agent.revision_not_found`. A pin freezes instructions, model and tools; access settings, enablement and the open-channel check still come from the current revision, and authenticated conversations still end when the current revision changes. See [Entry point revisions](docs/yaml-catalog.md#agent-entry-revisions).
- A2A publications take `channel` or `pipeline_revision`; each task starts from that stored pipeline revision. An unpublished one fails `invoke` with `not-found`.
- The console shows a trigger's revision or channel, a failed fire in its recent fires, an agent entry point's pin, and an A2A publication's channel.

### Changed
- **Breaking for other `RevisionStore` implementations:** the `stageflow/kernel` `RevisionStore` interface gains `setChannel`, `getChannel` and `listChannels`, and `RevisionStoreFixture` for `defineRevisionStoreConformance` gains a required `seedAgentRevision`. `stageflow/kernel` now also exports `MemoryRevisionStore` and the channel types.
- A run is now pinned to a catalog revision when its project folder and pipeline path name the same place through a symlink (for example macOS `/var` and `/private/var`). Such runs were left unpinned before.
- Run store schema 42: a `catalog_channels` table, `trigger_fires` rows may have no run and carry an error code, and agent sessions record the current revision they opened under. Pipeline channels are scoped to their project.

## [0.73.29] - 2026-12-13

### Added
- `stageflow/kernel`: a package entry with the kernel interfaces (`OwnerScope`, `BlobStore`, `RunEventStore`, `RevisionStore`, `TimerStore`, `InboundEventStore`, `RunQueue`, `SecretSource`, `ModelAccess`, `ToolExecutor`, `WorkspaceSnapshots`, `AgentStorePort`, `ArtifactStorePort`, `RunStore`), their in-memory implementations and the helpers an implementation needs. No Host wiring.
- `stageflow/conformance`: a package entry with the suites Core runs against its own implementations, one `define*Conformance` function per interface, so another implementation can be tested with the same checks. `vitest` is an optional peer dependency used only by this entry. Both entries follow semver; an interface change is a breaking change for other implementations and its changelog line says so. See `docs/kernel-interfaces.md`.

## [0.73.28] - 2026-12-13

### Changed
- Internal: the operator agent, Workshop and Guide open their Pi session through the session-step primitive (`src/agent/sessionStep.ts`). No Host file builds a Pi session any other way; a test checks it. The primitive now binds the built-in file and shell tools to an executor for every session. The operator agent, Workshop and Guide have none, so they pass an executor that refuses every call (`src/toolExecutor/refusing.ts`): a built-in tool added to them later fails instead of running on the Host. No change to what they can do.

## [0.73.27] - 2026-12-12

### Changed
- An agent's `bash` no longer sees the Host environment. Project agent built-in tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) run in the project root through a tool executor, and `bash` gets a curated environment built with the stage rules: the stage allowlist, any name in `STAGEFLOW_STAGE_ENV_ALLOW`, and the Host's `HOME`. Provider keys, control tokens and other Host variables are left out. To pass one more variable, add its name to `STAGEFLOW_STAGE_ENV_ALLOW`. The processes an agent's tools start are killed when its session is released. An agent's `grep`, `find` and `ls` search only inside the project root; `~` paths, paths outside it and symlinked paths are rejected.
- The agent path guard and the memory-store `bash` check also hold in the executor, before anything is written or run. The agent tool gate, approvals and eval sessions allow exactly what they did.
- Internal: project agent turns and judge calls open their Pi session through the session-step primitive (`src/agent/sessionStep.ts`), as stage attempts do.

## [0.73.26] - 2026-12-12

### Changed
- `STAGEFLOW_STAGE_EXECUTION` now defaults to `inprocess`: a Pi stage's model loop runs in the Host, with the curated stage environment and Host-held model credentials. It has no crash or memory isolation; a crash or a memory-hungry session affects the whole Host. To switch back, set `STAGEFLOW_STAGE_EXECUTION=process` and restart the Host. `process` is deprecated and stays for one release; the Host logs one deprecation line when it is set. Any other non-empty value logs one warning line and runs `inprocess`. Claude and `cursor/...` stages keep their stage worker in either mode.
- Internal: stage attempts open their Pi session through one session-step primitive (`src/agent/sessionStep.ts`). It opens the model through `ModelAccess`, builds settings and compaction wiring, binds the built-in file and shell tools to the stage's tool executor and counts usage once. The two duplicated stage session paths (a new attempt and the answer reconstruct) are gone. No change to what a stage can do.

## [0.73.25] - 2026-12-12

### Added
- Internal: a workspace snapshot and restore interface (`WorkspaceSnapshots`) with a local no-op and an in-memory implementation, and an optional `snapshots` port on the next engine that snapshots a waiting run and restores before it continues (`WorkspaceSnapshotted`, `WorkspaceRestored`). Not wired into real runs; no behaviour change.

## [0.73.24] - 2026-12-12

### Changed
- With the stage container sandbox (`STAGEFLOW_STAGE_CONTAINER_IMAGE`), after-phase `command` verify checks run inside the stage's container, where the agent's own `bash` runs, not on the Host. A stage bound to a checkout runs them in `/workspace/checkout`; any other stage runs them in `/workspace`. A check's `cwd` is relative to that folder. They get the container's environment, not the Host's stage environment. A verify command that names Host paths (for example the run workspace's `stages/<stage>/attempts/<n>/` layout) must use the container's layout (`/workspace/work`, `/workspace/artifacts`). The image needs `bash`; the documented image (`docker/Dockerfile.bash-sandbox`) has it, and `git`. Without the sandbox nothing changes.
- A `bash` command in the stage container that runs past its timeout now reports as a timeout, not as a failed `docker exec`.
- With the stage container sandbox, a stage's function tools run inside the stage's container. The Host copies one self-contained runner file to `/tmp` in the container and starts it with the image's `node`, so the image needs `node`; the documented image has it. Without `node` such a call fails with the new code `runtime_unavailable`. The Host still answers every file, environment and network request, and the time limit and the call queue stay on the Host. Function verify checks and function routes stay on the Host, because the stage's agent shares the container. Calls with no run (agent function tools, the console's Test, `sf` commands) and stages without the sandbox also run on the Host.
- A `command` verify check keeps the first 64 KiB of its output and is judged by its exit code however much it prints, in the container too. A container `command` check or `bash` command that runs past its timeout is stopped inside the container as well.
- Internal: function code runs through the tool executor interface. `ToolExecutor` gains `spawn` (a long-lived process with piped stdio: local `child_process.spawn`, container `docker exec -i`), and the function runner speaks JSON lines over stdin and stdout instead of a fork IPC channel. The messages are unchanged. The build adds `dist/functions/runner.bundle.mjs` (esbuild is a new devDependency).
- Internal: `checkout_changes` takes its snapshot through the tool executor interface (one `bash` script running `git` and `sha256sum` or `shasum`). It still reads the Host checkout, which the sandbox syncs back before verify. Stored baselines keep their format.

## [0.73.23] - 2026-12-12

### Changed
- Internal: every artifact table read and write goes through the artifact store interface: publish, in-session publish, declared-deliverable indexing, refresh, binding queries and search index upkeep included. Agent and run lookups go through the agent store and a new `RunStore.readRunIdentity`. Artifact primary keys and the artifact full-text index include the owner scope (schema version 41). No behaviour change.

## [0.73.22] - 2026-12-12

### Changed
- Internal: artifact origin approvals, the store check and indexed-artifact retention behind the artifact store interface; no behaviour change.

## [0.73.21] - 2026-12-12

### Changed
- Internal: artifact rows behind an interface (reads and session scope first); no behaviour change. Artifact tables record `owner_scope` (schema version 40).

## [0.73.20] - 2026-12-12

### Added
- `GET /api/capabilities` lists what this Host offers (`provider_setup`, `agent_backend:claude`, `model_provider:cursor`, `browser_sessions`, `inbound_email`, `local_tool_servers`, `stage_sandbox`), each as `{ id, available, reason? }`. `GET /api/host-info` adds the same list as `capabilities`.
- `STAGEFLOW_DISABLED_CAPABILITIES` switches off `provider_setup`, `agent_backend:claude`, `model_provider:cursor`, `inbound_email` or `local_tool_servers`. Their routes, `sf providers login`, `logout`, `source` and `detect`, and `probe_project_mcp` answer `capability_disabled`. A pipeline that needs a switched-off model family or a `stdio` MCP server fails validation with `stage.capability_unavailable`, and a stored run that needs it fails its next attempt, resume or answered wait with that code. An Agent turn that lists a `stdio` MCP server fails while `local_tool_servers` is off. The console hides provider setup, shows Host-supplied providers as "Set up by the Host", and leaves switched-off families out of the model picker. An unknown id stops the Host at start. Unset, everything stays on.

## [0.73.19] - 2026-12-12

### Added
- `SF_ENGINE=next` runs that pipeline on the next engine (opt-in preview). The current engine stays the default. A pipeline the next engine cannot run (today only a legacy `fork`) still starts on the current engine. Operator actions, the console, `get_run` and `sf runs` read the same run tables. The store records `runs.engine` (schema version 39).

## [0.73.18] - 2026-12-12

### Changed
- `STAGEFLOW_STAGE_EXECUTION=inprocess` now isolates the stage environment and keeps model credentials in the Host. Every `bash` command, `command` verify check, stage MCP server and browser env gets the curated stage environment instead of the Host's. The loop opens its model only through the Host's model access, so a stage sees no provider variable or auth file path. Abandon and cancel now stop an in-process stage and kill the processes its tools started. Claude and `cursor/...` stages still run in a stage worker. `process` stays the default.

## [0.73.17] - 2026-12-11

### Changed
- Internal: run admission and queue behind interfaces; no behaviour change.

## [0.73.16] - 2026-12-11

### Changed
- Internal: artifact content through a blob store; no behaviour change.

## [0.73.15] - 2026-12-11

### Changed
- Internal: agent store behind an interface; no behaviour change. Agent tables record `owner_scope` (schema version 38).

## [0.73.14] - 2026-12-11

### Added
- Webhook deliveries are deduped by the first header present: `Idempotency-Key`, `X-GitHub-Delivery`, `X-Gitlab-Event-UUID`, `Webhook-Id`, or `Svix-Id`. A repeat answers `200` with the first run id and does not start another run. A delivery still in progress answers `202`. A failed start forgets the key so a retry can fire. A second delivery waits briefly for an in-flight start before answering `202`. An agent delivery left in progress by a dead attempt starts a turn on the next delivery. Agent inbound messages use the same `inbound_events` table (schema version 37). Rows older than 30 days are pruned.

## [0.73.13] - 2026-12-11

### Changed
- Internal: agent file and shell tools run through a tool executor interface; no behaviour change.

## [0.73.12] - 2026-12-11

### Changed
- Schedule triggers, GitHub polls and agent schedules run on durable timers; an overdue schedule fires once after a restart. Behavior for a local user is unchanged: `STAGEFLOW_TRIGGER_TICK_INTERVAL_MS`, `STAGEFLOW_GITHUB_POLL_INTERVAL_MS` and `STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS` still set how often the catalog is re-scanned (GitHub: how often each trigger polls), and `0` still turns a source off. The store gets a `timers` table (schema version 36).

## [0.73.11] - 2026-12-11

### Fixed
- `checkout_changes` judges a stage against the checkout as it was when the stage first started, not when the current attempt started. Retries, resumes and repairs of a stage no longer fail because an earlier attempt already made the edits. A feedback-loop replay of a stage and each clone instance still start from a fresh baseline. The failure message now names the claimed paths that did not change and the baseline they were judged against. This is Host code, so retries of runs already stored use it too: the first retry after the upgrade reuses the earliest attempt's `completion-checkout-before.json` when no stage-level baseline exists yet.

## [0.73.10] - 2026-12-11

### Changed
- A stage with no `timeout_ms` is no longer stopped after 60 minutes. Stageflow imposes no time limit unless the stage sets `timeout_ms`; with it set, behavior is unchanged. A run keeps the catalog revision it started with, so a run started before this change keeps the 60-minute limit; start a new run to get the new behavior.

## [0.73.9] - 2026-12-11

### Changed
- Docker: the compose file and the `docker run` examples start the Host with no control token. The console, MCP and `sf` clients connect without one. Compose sets `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` (safe only while the port is published on `127.0.0.1`, which it still is) and `STAGEFLOW_REQUIRE_CONTROL_TOKEN=0`. To turn the token back on, set `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` in `.env`.
- `STAGEFLOW_REQUIRE_CONTROL_TOKEN` set to true in the environment now wins over `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1`: the Host generates the token instead of skipping it. A config-file `require_control_token: true` still yields to the opt-in. This only adds a token, so it cannot weaken a setup.
- `scripts/docker-smoke.sh` checks both the default (no token) and the opt-in (token on, with the unauthenticated bind also set).

### Docs
- Docker: new "Control token" and "Turn on the control token" sections cover what the default protects (loopback publish, `Host` and `Origin` checks) and what it does not (other local processes, code in a stage), the volume-recreation caveat, and that `/data/control-token` is readable by the stage worker user.

## [0.73.8] - 2026-12-10

### Changed
- Internal: the next engine runs Clone Chains (minting, parallel and sequential instances, cohorts on loop replay) from its event log.

## [0.73.7] - 2026-12-10

### Changed
- Internal: the next engine runs feedback loops (send back, continue, max replays, operator decisions) from its event log.

## [0.73.6] - 2026-12-09

### Changed
- Internal: the dual-engine harness compares function-verify and browser-human-login.

## [0.73.5] - 2026-12-09

### Changed
- Internal: the dual-engine harness never races a failure against a zero-delay completion.

## [0.73.4] - 2026-12-09

### Fixed
- A fan-in join no longer runs after a sibling stage fails when its other parents were skipped. The failure now halts scheduling before the skipped parents are persisted.

## [0.73.3] - 2026-12-08

### Changed
- Internal: the next engine runs conditional routes (`if`) and function routes from its event log.

## [0.73.2] - 2026-12-07

### Changed
- Internal: the next engine handles verify repair, manual recovery, retry, resume and abandon as events.

## [0.73.1] - 2026-12-06

### Changed
- Internal: the next engine handles operator gates as events; a waiting run holds no process.

## [0.73.0] - 2026-12-06

### Changed
- Control tokens are off unless you set one, or turn generation on with `require_control_token: true` in `$STAGEFLOW_HOME/config.yaml` or `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1`. A loopback Host no longer mints `control-token` on first start. A bind that is not loopback still refuses to start without a token. The shipped Compose file sets `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` because the process inside the container binds `0.0.0.0`.

## [0.72.1] - 2026-12-06

### Changed
- Internal: the next engine skips stages downstream of a failed stage, like the current engine.
- Internal: the dual-engine harness orders stage completions explicitly; no timing exemptions.

## [0.72.0] - 2026-12-06

### Added
- `POST /api/triggers/:id/webhook` accepts an `Idempotency-Key` header (1 to 255 characters); a repeated delivery with the same key returns `201` with the existing run and `duplicate: true` instead of starting another run.
- Writing a trigger file outside every `catalog.triggers` root returns the warning `trigger.outside_trigger_root`, since such a trigger is not listed or fired.

### Changed
- Internal: the HTTP server is split into route modules under `src/server/`; catalog file I/O, join readiness and `route_if` evaluation moved to `src/config/`; operator gates moved to `src/hitl/`; scheduling gates moved out of `src/runtime/`.
- Internal: awaited I/O runs through Effect at the existing Promise boundary. CLI, HTTP, MCP, and YAML behavior is unchanged.

### Fixed
- Request bodies over 16 MiB are refused with `413 payload_too_large`; bad JSON, non-object bodies and malformed paths return `400` with `invalid_json`, `invalid_body` and `invalid_path`.
- A new `ask_operator` answer over 64 KiB is refused with `ANSWER_TOO_LARGE` (answers stored earlier still replay); answers reach the resume worker on stdin, and `POST /answer` acknowledges with `202` within about 2 seconds.
- Cancel kills the whole stage process tree. `wait_run` treats `cancelled` as terminal and stops on client disconnect.
- MCP and A2A waits abort at shutdown with `503 host_shutting_down`; shutdown phases are logged as `host.shutdown.phase`.
- `host.lock` carries a heartbeat (2 s interval, stale after 6 s) and a second Host is refused with `host_locked`.
- The cost of failed and timed-out attempts stays in run totals.
- A cancelled pipeline run maps to the A2A `canceled` state.
- `read_pipeline`, `validate` and `start_run` default to the workspace root in MCP; `sf restore --json` formats errors as JSON.
- `POST /api/telemetry/reset-id` is refused with `409 TELEMETRY_LOCKED` while telemetry consent is locked.

## [0.71.13] - 2026-12-03

### Changed
- Internal: a test harness runs every pipeline fixture on both engines and compares the results.

## [0.71.12] - 2026-12-02

### Changed
- Internal: the next engine schedules linear and DAG pipelines from its event log (not used by runs yet).

## [0.71.11] - 2026-12-02

### Changed
- Internal: run event types and an append-only event store for the next engine (not used by runs yet).

## [0.71.10] - 2026-12-02

### Changed
- Runs pin a catalog revision: editing pipeline, stage, function or task files during a run no longer changes it. `sf runs show` and run detail show the revision.

## [0.71.9] - 2026-12-01

### Changed
- Internal: pipelines compile into content-hashed catalog revisions (not used by runs yet).

## [0.71.8] - 2026-12-01

### Changed
- Internal: pipeline and task loading reads through a catalog source; `include` and `uses` paths must stay inside the project folder.

## [0.71.7] - 2026-11-30

### Changed
- Internal: browser profiles and channel secrets use the run's or caller's owner; remaining hosted gaps are tracked in code.
- A pipeline with a browser stage now says when `agent-browser` is not installed and how to install it, in `sf doctor`, `sf run` and run start errors.

## [0.71.6] - 2026-11-30

### Changed
- Internal: every Pi model runtime is opened through one model access interface that takes an owner.

### Fixed
- The console's control token field no longer clears what you typed or pasted. Other requests failing with 401 while the prompt was open reset the field.

## [0.71.5] - 2026-11-29

### Changed
- Internal: per-user state lives in objects the Host owns instead of module-level variables; an architecture test lists the module state that remains.

## [0.71.4] - 2026-11-29

### Changed
- Internal: the Host no longer puts credentials or credential paths into its process environment; an architecture test keeps new writes out.

## [0.71.3] - 2026-11-29

### Added
- Internal: Stageflow's own secret files are read and written through one secret source; files and formats are unchanged.

## [0.71.2] - 2026-11-29

### Added
- Internal: runs record the owner that started them; a local install always uses the single local owner.

## [0.71.1] - 2026-11-29

### Added
- Internal: an architecture test keeps new direct database, process and filesystem access out of feature code.

## [0.71.0] - 2026-11-29

### Added
- **In-console and CLI updates** for stable releases: the Host can check npm for newer versions (opt-in, off in CI and managed consoles), show release notes in **Settings → Updates** and the rail footer, and apply **npm global** upgrades on macOS and Linux when the prefix is writable — with drain, backup, detached updater, health check, and automatic rollback on failure. Other install methods get copyable commands (Docker, pnpm/yarn/bun globals, source). CLI: `sf update --check`, `sf update [--yes]`, `sf update --rollback [--yes]`. See [Updates](docs/updates.md).

## [0.70.0] - 2026-11-28

### Added
- **Product telemetry** (opt-in, off by default): the Host may send anonymous usage events — version, platform, provider kind, coarse run and agent outcomes, feature adoption, and a daily heartbeat — through a typed registry with no prompts, paths, names, or secrets. Consent lives in `$STAGEFLOW_HOME/telemetry.json` with a resettable Install ID; manage it from the one-time console prompt, Settings → Privacy & telemetry, or `sf telemetry status|on|off`. Environment locks honor `DO_NOT_TRACK`, `STAGEFLOW_TELEMETRY`, and `CI` from a snapshot taken before startup. Events go through a Stageflow relay that checks them against the registry and holds the PostHog key, so no key ships in the package. See [Product telemetry](docs/telemetry.md).

### Fixed
- TypeSafe (Jev, used for eval failure sorting) is always listed under Providers, connected or not, and can be connected or disconnected from there. The key is stored where eval triage already reads it.

## [0.69.0] - 2026-11-28

### Added
- Agents **save_card**: an agent with `ui.present`, `ui.persistence: conversation` and `artifacts.write` (`save_artifact`) gets the same `save_card` the Guide uses. It saves a card already drawn in the session (latest, by title, or by id) as an artifact owned by the agent, returns the same artifact when the same card is saved again, and shows the saved artifact in the reply. The stored program is scrubbed the same way `publish_artifact` scrubs content. Anonymous visitors on a public link get it only with `web_chat.public_tools`, and their saves are session artifacts of that conversation. Eval sessions stub it. Not-found is `ui.card_not_found` (the Guide keeps `guide.card_not_found`).

### Changed
- The catalog default model with OpenRouter connected is `openrouter/anthropic/claude-sonnet-5.5` (was `openrouter/nvidia/nemotron-3.5-lightning:free`). `sf init` with only OpenRouter configured uses the same id.
- A new `$STAGEFLOW_HOME/workspace` manifest no longer lists a `catalog.triggers` root (triggers start empty). Shipped `docker-compose.yml` no longer auto-registers the in-image `triggers-readiness` catalog.
- `present_ui` behaves the same for agents and the Guide: a card or one-off program without a title takes the manifest's `title`, then a markdown heading, then "Card" (artifacts mode used "Chat"); a missing `manifest.kind` is `artifact.invalid_shape`; a `live.html` card or one-off program is refused (`ui.kind_not_granted`) while chat readers cannot reach the HTML sandbox; parallel calls count toward the four-card reply cap; the Guide answers an artifact key with `ui.key_needs_artifacts`.
- Generative UI is one core module, `src/genui/`, used by stages, project agents, public chat visitors and the Guide: one validator per card kind shared by `present_ui` and `publish_artifact`, each tool defined once, one per-reply card budget and per-minute limit, one prompt composer, one `save_card`, and an owner registry (`src/artifacts/owners.ts`) for artifact owner kinds. The console's HTML cards and live HTML artifacts share one sandbox frame, which now also stops the resize loop on the artifact page. Contributor docs: [Generative UI internals](docs/generative-ui-internals.md).

### Fixed
- An HTML card or one-off `live.html` program whose manifest carries a `title` takes that title instead of being refused with `artifact.invalid_shape`.
- In artifacts mode, a one-off `live.html` program is shown as a session artifact instead of failing validation.
- The resize-loop guard no longer clips a live HTML artifact that grows on refresh: it locks only on equal increases that arrive right after the previous resize, and new binding data unlocks it.

## [0.68.0] - 2026-11-26

### Added
- Live card library: `PieChart` (pie and donut), `AreaChart`, `ScatterChart`, `RadarChart`, and `HorizontalBarChart`; prompts tell agents to use the closest chart when the ideal type is not listed.
- HTML cards: with `ui.persistence: conversation` (default), agents may draw `live.html` cards in chat — a self-contained HTML document with optional vendored libraries, validated like live HTML but display-only (no bindings, no external origins). Public and protected web chat render them in the sandbox; `GET /api/public/chat/<slug>` advertises `sandboxOrigins` when the listener is up. `STAGEFLOW_SANDBOX_PUBLIC_ORIGIN` (an `https` origin on a host separate from the console and chat; otherwise ignored with a startup warning) points visitors at the sandbox through a reverse proxy. Agents are offered HTML cards only when visitors can reach a sandbox, and agents saved with the earlier default card pair get them too. The console's agent sessions and guide render HTML cards through the console's sandbox.
- Guide **present_ui**: the built-in Guide (`#/guide`) can draw the same conversation cards as project agents (declarative charts, markdown, HTML when the sandbox is reachable). Cards stay in the thread file for replay after a Host restart. See [Guide (console chat)](docs/console-guide.md).
- **run_stats**: read-only counts of runs by status, grouped by day, week, or pipeline over `created_at`. Agents with `runs.read` get it. Empty day and week buckets are included so a chart has no gaps.
- Guide **save_card**: saves a card already drawn in the Guide thread as a project artifact owned by the Guide (new owner `guide`, key `guide/<id>`), copying the program stored in the thread (secrets redacted); saving the same card again returns the same artifact. The chat shows the artifact and a link to Artifacts.
- Cards kept in the conversation: `ui: { present: true }` now draws display-only cards (`live.declarative`, `static.markdown`, or `live.html` when the sandbox is available) whose program is stored in the chat message, not the artifact store, and deleted with the conversation. Ask the agent to change a card and it draws an updated one. `ui.persistence: artifacts` keeps the old behaviour: cards saved as session artifacts, artifact keys, live data from `ui.functions` and buttons. Kinds default per mode, so `present: true` is enough.
- Public chat shows cards. An agent whose only extra is cards kept in the conversation may have a public chat link, and visitors (including protected web chat) see the cards. Channels get a card's plain-text fallback.
- Public chat links always open while the agent is enabled. **Visitors can use this agent's tools** (`web_chat.public_tools`) lets owners offer tools to anonymous visitors. Identity-only tools are withheld from visitors with a warning that names them: builtin file and shell tools, `browser`, and Stageflow tools that run code, change the Host's setup or reach other agents' conversations; for visitors `get_artifact` reads only project artifacts and their own session's; the form confirmation lists what visitors get and can set a $1 cost cap.
- Public chat shows artifacts published in that conversation when visitors can use the agent's tools (and on authenticated chat). The page loads them from `GET /api/public/chat/<slug>/threads/<id>/artifacts/<id or key>` and renders static, declarative, and live HTML inline. Live HTML stays in the sandbox. Artifacts from other conversations, project artifacts only referenced by key, and expired or deleted artifacts are not available. Live data is the stored snapshot.
- Chat generative UI: an agent granted `ui.present` with `ui.persistence: artifacts` can place an artifact in a console chat with `present_ui`, by key or as a one-off program saved as a session artifact that expires after 30 days unless promoted (`sf artifact promote`, MCP `promote_artifact`, or the chat button). The default artifact list leaves session artifacts out; `--scope session` and the Session tab show them.
- Chat actions: `POST /api/agents/:id/sessions/:sid/ui-events` lets a rendered part re-query a granted read-only binding, send a declared message, or request a tool call that waits on the usual approval. Forms and approval cards are also chat part kinds.
- Channel capabilities: every channel provider declares how it shows UI parts. Email, Slack, Telegram and iMessage replies carry the part's plain-text summary, never a console URL.
- Artifacts: the console, `sf artifact`, the MCP `artifacts` toolset and the run page list, publish, version, search and expire artifacts a stage or agent publishes. Static kinds render in the console; `live.declarative` programs render from a manifest and bind read-only functions with viewer arguments, refresh and snapshots; `live.html` runs in a second-origin sandbox with vendored Chart.js, D3, ECharts, Leaflet and Mermaid and a host bridge (`window.stageflow`), with per-origin approval.
- The run page's Artifacts tab lists the artifacts a stage published, each linking to its Artifacts page entry with its project. `GET /api/runs/<id>`, `sf run --json --include stages` and `sf runs show --json` carry `published_artifacts` per stage.
- `examples/ui-showcase/`: a catalog with every artifact kind, a seed script that needs no model, and a pipeline that has a model generate five of them.
- [Working against a running Host](docs/working-against-a-host.md): a checklist for agents that create and run work on a Host that is already up (find it and its `home_id`, write into `workspace`, run through the Host, confirm it is visible), with matching skill references and an `AGENTS.md` section.
- `sf run`, `sf runs` and `sf artifact` warn on stderr when the running Host uses a different home than the process (opt out with `STAGEFLOW_NO_HOST_HOME_WARNING`).
- MCP write tools return the project and a console link for what they wrote, and `read_pipeline` stays readable on read-only roots.

### Changed
- Public chat no longer closes when an agent has tools. Visitors chat without tools until the owner turns on **Visitors can use this agent's tools**; the agent page shows a short note when tools are withheld (`webChatNote`).
- The Artifacts page opens on All projects. The Agents, Functions and Catalog skills pages show how many items sit in other projects and let you switch; a project switch applies to that page only and clears when you leave.
- MCP write tools default to the `workspace` project instead of requiring a root.
- Agent `get_artifact` is pinned to the session's project. Artifact project identity is compared in one helper, so the symbolic `workspace` id and an absolute catalog path match.

### Fixed
- Live HTML in Docker reaches the sandbox listener when `STAGEFLOW_SANDBOX_PORT` is set and the port is published on `127.0.0.1`, without an in-container forwarder.
- The console build (`npm run ui:build`, the Docker image) no longer type-checks the server: small modules keep node-only code out of the UI type graph.
- Live artifact refresh and queries match the stored project by wire id; snapshots are dropped when a binding's function changes; a vendored library read error no longer fails the page; record sync ignores stale responses.
- Scope switches on the Agents and Catalog pages cancel in-flight loads that would overwrite the new view.
- The public chat page no longer goes blank as soon as a reply starts streaming (React "maximum update depth"): message selectors return stable values.
- A conversation that hits a limit says which one (`limit`: `turns`, `minutes`, `cost` on `web_chat.limit_reached`) and offers **Start a new chat**. `limits.session_minutes` now counts idle minutes since the last message (it used to count from the session's start, which cut off active conversations); the form calls it "Close after idle", and "Messages per session" replaces "Model turns per session".
- Markdown cards and artifacts on the public chat page get their headings, lists and spacing (the page loads the design-system styles the first time one is shown).
- An artifact presented without a title takes the manifest title or the markdown's first heading instead of "Chat"; a `present_ui` call without `manifest.kind` says which kinds the agent may use.
- An HTML card or live HTML page that sizes itself to its frame (`min-height: 100vh` plus padding) no longer grows to the 4000px limit and shows up blank: the sandbox shell and the chat card stop that resize loop, and the prompt tells agents not to size cards to the viewport.
- The public chat page keeps the open conversation in the address (`?c=<id>`), so a refresh or the back button returns to it instead of a new chat.

## [0.67.0] - 2026-11-16

### Fixed
- An authenticated customer channel can be open to every customer. `allow_from: ["*"]` with `channel.access: authenticated` no longer trips `agent.channel_open_with_tools`: each sender is mapped to their own account or gets the fixed reply, and the agent is already limited to customer resource tools. An allow-list channel open to anyone still cannot have tools.
- AgentMail senders on an authenticated channel are admitted. The Host looked for a DMARC field AgentMail does not send, so every sender was refused as `dmarc_failed`. It now reads AgentMail's recorded verdict (`authentication_results`, fetching the stored message when the stream event leaves it out) and admits a sender only on `dmarc: pass` for the From address's own domain. Requires `agentmail` 0.5.54. Email accounts (IMAP) still cannot serve an authenticated channel.
- A step-up link now signs the customer in. It used to show raw JSON (`{ "requiresSignIn": true }`), and in a running Host it pointed at a slug that did not exist. It now redirects to the agent's OIDC provider, and the callback shows a short page instead of handing out a chat bearer. The link uses the slug of the agent's protected web chat that the OIDC callback is registered on. An agent without an active OIDC connection gets no link (audit `step_up_sign_in_missing`). The reply also says the link works once, for ten minutes, and asks the customer to send the question again after signing in.

### Added
- Agent evals for cross-customer leakage: cases may set `metadata.principal` to a fixture customer identity; the eval session runs customer resource tools against an in-memory fixture order adapter (not the live identity store or order API). The deterministic `consumer_scope` grader fails on out-of-scope tool success or leaked fixture resource ids or statuses in the conversation subject. Sample: `examples/evals/leakage-sample.*`.
- Customer resource contract for protected agents: Host settings declare resource types (`orders`, `account`) with fixed `/stageflow/…` paths on one downstream API. Tools `orders.list` and `account.profile` join `orders.status`; list calls use the mapped account only and refuse foreign rows. See [Customer resource API contract](docs/order-api-contract.md).
- A channel identity connection maps an iMessage, Telegram or email sender to a customer account. The Host calls `POST /stageflow/resolve-sender` on the order API (cached for five minutes) and falls back to the assignment table; a revoke wins. An unmatched sender gets the operator's fixed reply and the agent does not run. See [Order API contract](docs/order-api-contract.md).
- `channel.access: authenticated` runs admitted channel sessions under the consumer gate (same tool limits, authorization re-checks and buffered output as protected web chat). Enabling such an agent requires identity, a registered channel connection and a consumer-safe tool list (declared customer resource tools only).
- Step-up verification for weak channel sessions: private tools can require `provider_verified` or `signed_in`, email senders need aligned DMARC pass to map, and the Host issues a one-time sign-in link (10 minutes) that raises a matching channel session to `signed_in` for 12 hours after web or handoff sign-in. The link is an absolute URL from `STAGEFLOW_PUBLIC_CHAT_URL` or `STAGEFLOW_PUBLIC_URL`. The Identity page can register the channel connection.
- On a channel the agent is told who is writing: the system prompt gets a Sender section with the channel and the sender's address, phone number or user id as the provider reported it, and a note that anything a message claims about its author cannot be checked. A thread in a Slack channel is described as shared. Compaction never rewrites it.

### Changed
- **Agents are no longer experimental.** The agent definition file, `/api/agents`, the public web chat API, `sf agents`, the agent MCP tools and the Telegram, iMessage and AgentMail channels keep their shape between releases. The console no longer marks Agents, Agent sessions and Connections with **Exp**. Still experimental: Slack (agent channel and stage sends; not yet tested end to end, marked **Exp** on the Connections page), A2A, WhatsApp, email rules and the Claude and Cursor backends. The agents page gains [Who should talk to a channel agent](docs/agents.md#who-should-talk-to-a-channel-agent).
- **An agent that anyone can message can no longer have tools.** With `*` or a public mail domain (`@gmail.com` and the like) in `channel.allow_from`, an agent that has tools, skills, memories, project context or sub-agents cannot be enabled (`agent.channel_open_with_tools`). **An agent already enabled like this shows Needs setup and stops answering on its channel after the upgrade** until you list its senders or remove those. Every sender on a channel is trusted alike, so an open channel gave strangers all of them. An agent that only talks may stay open.
- A channel conversation belongs to its sender. A second allowed person who writes into the same email thread gets a session of their own instead of continuing the first person's. A Slack direct message is now one session per person (it used to be a new session for every message); a thread in a Slack channel stays shared. A message with no sender is ignored.
- Telegram senders are identified by their numeric user id, which never changes. `allow_from` takes the id (`123456789`); the Host log names the id of a sender it refused. A `@username` entry still works and warns (`agent.channel_username_entry`), because a username can be taken over by someone else. Telegram groups, supergroups and channels are ignored: the agent answers one-to-one chats only.
- **Identity is no longer experimental on a self-hosted Host.** Customer sign-in, protected chat, the customer resource API (`orders.status`, `orders.list`, `account.profile`) and authenticated customer channels (iMessage, Telegram, AgentMail) keep their shape between releases. The console no longer marks Identity with **Exp**. A2A stays experimental. Writes (returns, address change) are unfinished. Slack stays an allow-listed internal channel: an authenticated Slack agent refuses every sender. The built-in `/chat/<slug>` page has no sign-in; protected web chat uses an embedded client. Step-up links need `STAGEFLOW_PUBLIC_CHAT_URL` or `STAGEFLOW_PUBLIC_URL`; with no usable origin the Host records `step_up_origin_missing` and the turn fails as `identity.step_up_required`. See [Consumer identity](docs/consumer-identity.md) and [Who should talk to a channel agent](docs/agents.md#who-should-talk-to-a-channel-agent).

### Fixed
- An authenticated channel no longer runs the model when the sender is not admitted (identity off, no channel connection, or a provider the channel gate does not handle). The turn is not started; a turn interrupted earlier is failed with `identity.verification_required`.
- After a sign-in elevation lapses, the next message on that channel stores the new sign-in link as the assistant reply (`identity.step_up_required`) instead of failing the turn with `agent.backend_failed` and sending nothing.
- The leakage eval grader no longer treats the case's own user prompt as a leaked secret. It grades assistant text, the final reply, and tool results.
- `sf archive` without `--include-secrets` no longer carries OIDC client secrets and provider refresh tokens. They are stored in rows of the identity database, which the archive copied whole. The copy now has them removed (the manifest says so); people, access, revocations and replay protection are kept. Enter the client secret again after restoring such an archive.

### Removed
- AgentMail webhooks for agents. `POST /api/agent-inbound/<connection id>` answers `404` for an AgentMail connection and the connection form no longer asks for a webhook secret (one saved earlier is ignored, and the connection keeps working). The route checked a signature header and a body shape AgentMail does not send, and a webhook carries no mail headers, so automatic replies could not be told apart. Mail reaches an agent over the stream the Host opens, as before.

## [0.66.0] - 2026-11-17

### Added
- `sf ready` — onboarding readiness checklist (`--pipeline`, `--json`).
- `sf host status` and `sf starters list|install` for the global workspace catalog.
- `sf init --fix-model` rewrites hello scaffold `CHANGE_ME` after a provider connects.
- `sf providers list` and `sf providers status` accept `--json`.
- `sf run` preflight blocks `CHANGE_ME` model placeholders (provider mismatches stay on `sf ready`); logs when a background host is auto-started.

### Changed
- `sf validate` warns on `CHANGE_ME` model placeholders.
- `sf providers login` installs workspace starter pipelines when a provider connects (same idempotent copy as the host).
- Quickstart documents the Node golden path (`npx`, provider-before-init, `sf ready`).

## [0.65.1] - 2026-11-15

### Fixed
- A default `sf archive` keeps the model routing in `agent/models.json` (base URLs, provider pins, model lists) and removes keys and headers from the copy; the manifest says so. It used to drop the whole `agent/` folder, so a restore into a new workspace lost the routing silently. With secrets included the file is copied as it is. A `models.json` that is not valid JSON is left out, with the reason in the manifest.
- Building an archive no longer reads the finished file a second time to get its SHA-256 (it is hashed as it is written), and the manifest's file list is streamed through a temporary file instead of held in memory twice. On 200,000 files the peak heap went from 167 MB to 99 MB.
- `POST /api/archive` uses the shared JSON body reader, and the one-archive-at-a-time slot belongs to each server instead of being a module flag with a test-only export. A refused output path is reported as `archive_out_denied` from its own check, not by rewriting a backup error message.

## [0.65.0] - 2026-11-15

### Added
- `sf archive`, `POST /api/archive` and `GET /api/archive/<name>` write and stream one tar.gz of everything the Host keeps, with a manifest of every file and everything left out. Secrets are excluded unless you ask.
- `sf restore` and `POST /api/restore` accept an archive: every file is checked against the manifest, replaced files are kept as `*.pre-restore-<ISO>`, secrets come back only if the archive has them, and an archive from a newer minor version is refused.

### Changed
- Docs and skills explain when to use `sf backup`, `sf archive` or `sf export` (a comparison table in the data-directory page), and the data-directory and Docker tables point to `sf archive` for the files `sf backup` leaves out.

### Fixed
- Archive restore no longer risks a half-restored data directory: destinations are checked before anything moves, the store is replaced last, and a failure puts every moved file back.
- Archives can hold files of 8 GiB or more (the size goes in a PAX record), skip files that vanish while a live Host is archived, are checked as a whole (links and folders against the manifest), and are walked without blocking the Host. Restoring unpacks an archive once instead of three to six times.
- Staging a `.tar.gz` backup through `POST /api/restore` stored it with a `.gz` extension, so the restore at the next boot read it as a bare database and failed. It keeps `.tar.gz` now.

## [0.64.1] - 2026-11-15

### Added
- Internal: the archive builder (`src/archive/`) that a later release exposes as `sf archive`. Nothing calls it yet, so no command, route or file format changes.

## [0.64.0] - 2026-11-15

### Upgrade notes

- `STAGEFLOW_PUBLIC_CHAT_URL` is new and optional. Leave it unset unless public web chat is served from its own hostname. A Host that receives it from an older release refuses to start on an unknown `STAGEFLOW_*` variable, so set it only on 0.64.0 or later.

### Added
- `GET /api/host-info` reports the Host's public addresses. `STAGEFLOW_PUBLIC_URL` now also sets the address shown in Settings → MCP server, and the new `STAGEFLOW_PUBLIC_CHAT_URL` sets where the agent web chat link and identity sign-in redirect point.
- On a workspace managed by a hosting platform, Settings → MCP server shows an API-key `Authorization` header in the client snippet instead of the control token field.

## [0.63.0] - 2026-11-14

### Upgrade notes

- **Host MCP tool names break.** The previous 124 tools are gone with no aliases. Clients, agent grants, eval mocks, and skills must use the 57 consolidated names and `kind` / `view` / `action` / `mode` fields. See [MCP — Toolsets](docs/mcp.md#toolsets) and `src/toolkit/toolRenames.ts`.
- **Bare `/mcp` is core-only (17 tools).** Add `?toolsets=` (or `all`) at session `initialize`, or reconnect from `get_started.unloaded_toolsets`. Changing the query on an existing session id does not upgrade the tool list.

### Added

- **MCP connect-time toolsets.** A bare `/mcp` URL registers the 17-tool core set; add `?toolsets=` (or `all`) to load agents, evals, connections, and other areas. Console **Settings → MCP server** builds the URL and client config from checkboxes. `get_started` lists unloaded toolsets and reconnect URLs. See [MCP — Toolsets](docs/mcp.md#toolsets).

### Changed

- **Host MCP tools consolidate to 57 names.** Merged tools pick behavior with `kind`, `view`, `action`, or `mode` fields. A grant or eval reference to a surviving name now covers every mode of that tool (for example `start_run` also grants stage reruns). Guide confirmation binds multi-mode tools (including `delete_runs` dry-run vs execute, and `save_trigger` enable vs full update). The full old→new map is `src/toolkit/toolRenames.ts` and the Appendix of `docs/plans/2026-11-14-1206-refactor-mcp-tool-consolidation-plan.md`. Agent eval dataset fingerprints change when they referenced renamed tools.

## [0.62.0] - 2026-11-14

### Changed

- **Host MCP `tools/list` annotations follow `TOOL_META.risk`.** Every tool gets `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` from its risk class (`read` / `write` / `destructive` / `external`), so `test_connection` is external/open-world, not hand-marked read-only. Listed input schemas omit `$schema`; tool descriptions no longer cite REST routes. See [Tool list shape](docs/mcp.md#tool-list-shape).

## [0.61.0] - 2026-11-14

### Added

- **A pipeline stage can use a console MCP server you signed in to.** The Host calls that server. The stage worker does not receive the access token, the refresh token, or the OAuth file key. Settings shows whether a signed-in server is usable by stages. See [MCP servers — OAuth sign-in](docs/mcp-servers.md#oauth-sign-in).
- **A stage can name the tools it may use.** `mcp: [server]` still means every tool of that server. A map names only those tools, and a list whose only entry is `"*"` means every tool of that server. See [YAML catalog — Stage MCP](docs/yaml-catalog.md#stage-mcp).

### Changed

- **A stage eval does not call a signed-in console server unless that run confirms it.** Pass `--allow-host-login` to `sf eval run`, or set `allow_host_login: true` on `run_eval`, `try_eval_case`, and `POST /api/evals/:id/runs`. This is separate from `allow_real_tools`. Stdio servers and HTTP servers that already have an API key still run without the flag.
- **An expired sign-in is refreshed on the Host** when a stage uses the server. If that sign-in has no stored token endpoint, the stage gets `needs_auth` and the Host does not send the refresh token to a newly discovered endpoint.

### Security

- The console login is not given to a repository checkout or a workspace catalog. A Claude stage fails before the model with `oauth_backend_unsupported` when a signed-in server remains. A named tool list on a server the worker runs itself fails before the model with `mcp_tool_allowlist_unsupported`.

## [0.60.0] - 2026-11-13

### Changed

- **New installs no longer see the test and dogfood examples.** The npm package and the Docker image stop shipping `examples/` as a read-only "Examples" catalog; only the eval samples that **Install sample eval** copies are kept. `examples/` stays in the repository for contributors and docs.

### Added

- **Starter pipelines for new installs.** A new workspace gets four starters in `$STAGEFLOW_HOME/workspace/starters/`, copied once, as soon as a provider is connected, with the pipeline `model` set to the default model: `topic-brief`, `draft-with-approval`, `parallel-research` and `triage-and-route`. They are ordinary files to run, edit or delete; a deleted starter does not come back, and existing workspaces are not changed. See [Quick start — Starter pipelines](docs/quickstart.md#starter-pipelines).

## [0.59.1] - 2026-11-13

### Fixed

- **Connecting a provider no longer jumps the row to the top.** On Settings → Providers, Connect and browser sign-in expand the row where it sits. The provider moves into Accounts after the connection succeeds.

## [0.59.0] - 2026-11-13

### Changed

- The first-run provider screen uses the current console layout. With a provider already saved, open it at `#/connect?preview=1`. Preview does not read or write saved keys.

## [0.58.0] - 2026-11-13

### Upgrade notes

- **Store migrations 020–022** add the function tables (definitions, revisions and pins, invocation history) and a stored route on stage executions. After they run, 0.57.x and earlier refuse the store (`store_schema_too_new`). Run `sf backup` first if you might roll back.
- **Eval config snapshots are version 2.** A run whose target attaches functions also records the function revisions it pinned. Fingerprints of targets without functions do not change, so existing comparisons still line up.
- **A project can now have a `functions/` folder.** The catalog file writer refuses function files (`use_function_api`). Write them from the Functions page, the HTTP API, or the MCP function tools.

### Added

- **Reusable JavaScript functions.** A function is a project file, `functions/<id>.function.yaml`, `.yml`, or `.js`, of kind `verification`, `routing`, or `tool`. Each call runs in a fresh QuickJS process the Host can kill (5 seconds by default, 30 at most; source up to 64 KiB). A stage attaches a verification as a `verify` check (`type: function`) and tools under `tools.functions`; the pipeline entry that owns `route` names a routing function; an agent attaches tools under `tools.functions`. Every save is an immutable revision, and a run keeps the revision it pinned. See [Functions](docs/yaml-catalog.md#functions) and the runnable examples [function-verify](examples/function-verify/README.md) and [function-tool](examples/function-tool/README.md).
- **A function only gets what it is granted.** It has no files, environment, or network of its own. It declares what it needs as the first statement of its source (`export const access = { artifacts, workspace, files, env, network }`) or with explicit `capabilities` and `bindings`. The Host derives and enforces the access, and each stage or agent that attaches the function must grant every capability (`sf validate` reports `function.under_granted`). API calls go through the Host: public https only, and a stored credential is added by the Host so the code never sees the secret. See [Access declaration](docs/yaml-catalog.md#function-access).
- **`context.artifacts` and `context.workspace`.** Each has `exists`, `stat`, `readText`, `readJson`, `list`, and `write`, relative to that root. `list` returns the immediate children, sorted, up to 1000 entries, and leaves out sensitive paths and symlinks that escape the root. `write` is tool-only.
- **A Functions page in the console** under Build. A directory with kind and problem markers; an editor with a source editor, an Access section that follows the `access` block in the code, a test panel that uses mock files, environment, and API responses unless you turn on real resources for that one run, and run history. Attaching a function to a stage or agent shows what it wants and asks you to allow it once. If the function's access changes later, the attachment shows "Access changed" and offers Review.
- **HTTP and MCP.** `/api/functions` lists, reads, creates, saves, duplicates, deletes, tests, and reads revisions and invocations. The MCP tools are `list_functions`, `get_function`, `list_function_revisions`, `get_function_revision`, `create_function`, `save_function`, `duplicate_function`, `test_function`, and `delete_function`, and they accept `project_root`.
- **`sf validate` checks functions.** It reports a missing function, a function of the wrong kind, an attachment that grants too little or more than the function asked for, and a function defined twice or under the wrong id.
- **Function documentation.** [Functions](docs/functions.md) covers the three kinds, writing the code, access and grants, attaching, revisions, testing, limits, result codes and troubleshooting. There are also [Create your first function](docs/guides-functions-first-function.md), [Functions in the console](docs/console-functions.md) and the [Functions API](docs/function-api.md).

### Security

- **A function's authority is its grant, not its code.** The code cannot widen its own access or the reserved `context` keys. `context.env` never receives provider tokens, GitHub tokens, or the control token.
- **API calls refuse private destinations.** Loopback, private, link-local, and cloud-metadata addresses are denied, including after a redirect or a second DNS answer, and a credential is never forwarded to a new host.
- **A tool with workspace write cannot create or replace agent or function definition files** (`agents/**/*.agent.yaml`, `functions/**/*.function.{yaml,yml,js}`), so one tool cannot widen another function's or an agent's authority. Pipeline and task files are not covered yet.
- **Agents and evals cannot test a function against real resources.**

### Known limits

- Stages on the Claude and Cursor backends cannot call function tools, because the model would see a prefixed name instead of the tool's name. A stage that attaches one fails preflight with that reason.
- A function test that supplies mock files fails with `permission_denied` when `TMPDIR` is inside `$STAGEFLOW_HOME`, as in the shipped Compose file. The console test panel does not send mock files yet, so set `TMPDIR` outside the data directory when you test file access through the API.
- Not verified against a real sandbox container: `list` in a stage that runs in a container. It is covered with a fake container filesystem.

## [0.57.0] - 2026-11-12

### Upgrade notes

- **Stop a running Host before you upgrade.** A 0.57 CLI reports an older Host on the port ("An older Stageflow Host is running on port 3847") and does not use it. `sf restore` refuses while anything answers on the port.
- **Store migration 019** adds `agent_sessions.rolled_from_session_id`. After it runs, 0.56.x and earlier refuse the store (`store_schema_too_new`).
- **`/livez` returns `service`, `version` and `home_id`.** `home_id` is a random id kept in `$STAGEFLOW_HOME/host-id`.
- **Control token file.** A normal `sf ui` or `sf mcp` start writes `$STAGEFLOW_HOME/control-token`. The CLI reads it when `STAGEFLOW_CONTROL_TOKEN` is unset. Export it for curl and MCP (`export STAGEFLOW_CONTROL_TOKEN="$(tr -d '\n' < ~/.stageflow/control-token)"` or `STAGEFLOW_CONTROL_TOKEN_FILE`). A second start on the same port reuses the file and does not replace it. Setting `STAGEFLOW_CONTROL_TOKEN`, `STAGEFLOW_CONTROL_TOKEN_FILE`, or a named `STAGEFLOW_CONTROL_TOKEN_<NAME>` deletes a leftover generated file so the CLI stops sending a token the Host no longer uses. `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` is the only supported way to omit bearer headers.
- **Editor save when the file changed on disk** offers overwrite, reload, or copy — it does not silently merge.
- **Every `/api/*` and `/mcp` request, including `GET /api/health`, now needs `Authorization: Bearer <token>`.** `/livez`, `/readyz`, `/api/auth-hint` and `/api/console-login` stay open. The token is in `$STAGEFLOW_HOME/control-token` (`~/.stageflow/control-token`; Docker: `docker exec <container> cat /data/control-token`) unless you set one.
- **A browser `Origin` must match the `Host` header, including the port.** Public web chat checks its own allow-list, `STAGEFLOW_PUBLIC_CHAT_ORIGINS`, and refuses others with 403 `web_chat.forbidden_origin`.
- **`pi_home` is no longer a credential source.** `~/.pi/agent/auth.json` is not read. Reconnect with `sf providers login <provider>` or set `STAGEFLOW_PROVIDER_<NAME>_API_KEY`. The setting is rewritten to `sf_owned` once.
- **A fresh install lists six examples** instead of the larger catalog.
- **`sf init` default Anthropic model** is `anthropic/claude-sonnet-5-5` when Anthropic is the only configured provider.

### Security

- **A local Host has a control token.** The first start writes `$STAGEFLOW_HOME/control-token` (mode 0600) and prints `Control token: …`, including in Docker logs. Later starts reuse that file and print only the path. If the logs don't show it, run `docker exec <container> cat /data/control-token`. A second `sf ui` on a port that already has this Host opens the console signed in. The console link carries a one-time code that expires in 60 seconds; the page exchanges it for the token. A stage does not receive the control token. Its cache, temporary and working directories are inside the data directory (`~/.stageflow` by default, `/data` in Docker), and an unsandboxed stage runs as your user, so it can find and read the token file. Use the stage container sandbox (`STAGEFLOW_STAGE_CONTAINER_IMAGE`) when a stage runs untrusted code. `/livez` and `/readyz` stay open, as do `/api/auth-hint` (the token file path, loopback callers only) and `/api/console-login` (the one-time code exchange, loopback callers only). Set `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` only when you mean to start with no token.
- **An `Origin` must match the `Host` header, including the port.** A page on another localhost port can no longer call the API.
- **A2A `run_stage` is off unless that caller sets `allow_run_stage`.** Invoking a published pipeline is unchanged.
- **Stage activity is redacted before it is stored.** `redaction-secrets.json` is removed after the worker loads it.
- **The recommended Docker commands no longer set `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND`.** The token is printed on first start. Later starts reuse it; `docker exec <container> cat /data/control-token` reads the file. Mounting `/var/run/docker.sock` is root on the host.

- **A control token file named by any operator token variable is never retired.** That covers named `_FILE` keys and symlinked spellings. A generated file is renamed to `control-token.retired`.

### Changed

- **Unfinished features are marked experimental.** Agents and web chat, channels, A2A, identity, browser attach / container hosts / live view, the Claude and Cursor backends, email rules, and Jev failure sorting still work. The console shows **Exp** on Agents, Agent sessions, Connections, Identity, and A2A; the README lists every experimental feature, and the console Agents, Connections and A2A pages say so at the top.
- **Example stages use Claude Sonnet 5.5 or Haiku 4.5.** Haiku 5.5 is not in the pinned Pi catalog. The github-release pipeline still uses Cursor.
- **A fresh install lists six examples:** hello-world, plan-review, conditional-fork, generic-fan-in, feedback-loop, and evals. The Docker image now ships the whole `examples/` folder, as npm does, so it lists them too.
- **`pi_home` is no longer a credential source.** Only `sf_owned`.
- **`sf <command> --help` prints that command.** `sf --help` stays the short index.
- **npm audit fixes** for zod, source-map-js, and the mailparser chain. Four high and fifteen moderate advisories remain where the fix is a breaking upgrade of Pi or the MCP adapter.

### Fixed

- **Draft validation no longer writes outside its temp folder.** The validate API, MCP and Workshop handle `../` stage paths and a pipeline id with a path in it.
- **Cancelling during a process-mode timeout resume leaves the run cancelled.**
- **Skill installs skip symbolic links.**
- **A new stage file under a symlinked folder that points outside the project is refused.**
- **`include:` fragments are validated also when the pipeline has `uses:` stages.**
- **A task loaded from another folder is saved back there.**
- **Unknown `/api/*` paths answer a JSON 404.**
- **A rolled-over channel session keeps the conversation.** Its first turn starts from the previous session's last six messages, and the console session page links to the session it continues.
- **"Run doctor" in the console runs the installed script** instead of reinstalling the skill. Doctor scripts get an empty temporary `HOME`.
- **A CLI 401 names the token source it used** (variable, file path or data directory), never the token.
- **The CLI never creates `host-id`** when it probes for a Host.
- **Package saves keep file modes and write through symlinked stage files.**
- **The editor's leave guard restores the URL after a cancelled link click, Back or Forward.** A closed Workshop conflict dialog no longer lets the next save overwrite.
- **A booting Host reports its data directory,** so `sf ui` and autostart never mistake another directory's Host for theirs.
- **The console editor keeps comments and unknown keys,** and refuses a save when the file changed on disk. Workshop and the stage editor (Catalog → Stages) use the same write. A save changes only the edited lines: comment spacing, flow maps, folded blocks, anchors and CRLF line endings stay as they were, and comments stay with their stage when stages are reordered, inserted or renamed.
- **Start queues a run when agent slots are full,** until the queue itself is full.
- **One Host per data directory.** A Host takes `$STAGEFLOW_HOME/host.lock` (pid and URL) before it touches run data, so a second Host on another port or address is refused with "Another Stageflow Host is using this data directory (pid …, http://…)" instead of reconciling the first Host's runs. A lock left by a crashed Host is replaced. A pending restore is applied only after the lock and the port bind, and `sf restore` refuses while a Host holds the lock.
- **Skill install rejects a name that would delete outside the skills folder.**
- **After an operator answer, the stage keeps its secrets and home.** Abandoning a stage stops that stage only. The run keeps its slot, checkout and scheduling halt while other stages run, records the abandon as the failure reason, and is not marked failed by the abandoned worker's exit or stripped of the others' browsers. Nothing new is scheduled and the run ends `failed`; `sf runs cancel` now stops stages still running on a failed run.
- **OpenAI models can run stages.** Every tool's parameters are an object at the root. `emit_stage_envelope`, `working_state`, `ask_operator` and three operator tools were unions, which OpenAI rejects ("got type None").
- **A stage resumed after an answer no longer drops the run's tracking** when it ends while sibling stages still run.
- **A channel thread rolls onto a new session when it reaches its turn or time limit.** Its cost limit counts the thread's spend over the last 24 hours, across rollovers, so a rollover does not reset it. A refusal names the cost limit when that is the one reached.
- **An eval whose graders all error fails,** instead of scoring as a pass.
- **`name.stage.yaml` matches `id: name`.**
- **Documented `STAGEFLOW_*` variables no longer stop the Host.**
- **`install.sh` checks `better-sqlite3` from the global install.**
## [0.56.0] - 2026-11-10

### Added

- **A human `sf run` shows the pipeline as it goes, and asks at a gate.** The terminal draws each stage with one line of what it is doing, keeps finished stages on the rail, and when the run ends prints the run id, `sf runs show`, the console link, and the run folder. On a terminal, a confirm or artifact gate offers accept and reject (an artifact gate also prints the file path), a free-text gate reads a line, and a multi-question gate asks each part. After the answer the timeline keeps moving until the run finishes. `--json` and a non-terminal still exit `2` and print `sf runs answer`, or `sf runs feedback-decide` when the park is a feedback-loop decision. Exit codes are unchanged.

### Changed

- **`sf runs show`, `list`, `waiting`, and `wait` use that same timeline.** `show` is a snapshot of one run. `list` is one line with status, time, pipeline, and id. `waiting` includes the question and the answer command. `wait` prints the snapshot when it returns. `sf trigger list` and `sf trigger show` are readable lines. `--json` is unchanged.

## [0.55.3] - 2026-11-05

### Fixed

- **Evals run on a Host bound to a private address.** A Host listening on one non-loopback IP (`STAGEFLOW_BIND`, as Stageflow Cloud does behind its gateway) refused the eval engine's callback to its own address as a forbidden host, so every case failed with `EVAL_ENGINE_ERROR: host callback answered 403`. The Host now also accepts its own listen IP on its own port. A wildcard or loopback bind is unchanged.
- **`cache.root` in `GET /api/health` and MCP `get_health` no longer shows a server path.** It reads `~/…` inside the user's home folder, `<home>/cache` under the Stageflow home (for example `sfhome/cache`), else the folder name.

## [0.55.2] - 2026-11-05

### Changed

- **CI runs the test suite in four shards.** The UI tests, typecheck, and the package install check run at the same time as the shards. `npm test` no longer packs the package; that check is `npm run test:pack`.

## [0.55.1] - 2026-11-05

### Fixed

- **Connecting OpenRouter asks for an API key again.** Since Pi 0.99, OpenRouter also offers a browser sign-in, and the console's **Connect** went straight to it. Connect now opens the API key field for any provider that takes a key, with **Sign in with <provider> instead** next to it; a provider with only a browser sign-in starts it as before. A Host's browser sign-in waits for a callback on the Host's own machine, so on a hosted workspace the key is the dependable choice.

## [0.55.0] - 2026-11-05

### Changed

- **Harness skills are five skills.** The suite is `stageflow`, `stageflow-pipelines`, `stageflow-agents`, `stageflow-operate`, and `stageflow-evals`. `skills/install-suite.sh` replaces those five directories and removes a leftover `stageflow-setup`, `stageflow-author`, `stageflow-session-capture`, `stageflow-delegate`, or `stageflow-run` directory only when that directory's `SKILL.md` `name:` matches. Upgrade: delete those five old directories under `.cursor/skills/`, `.claude/skills/`, and `.agents/skills/` (re-running the installer does this when `name:` matches).

## [0.54.0] - 2026-11-05

### Added

- **`PUT /api/catalog/file` creates files and checks each kind as itself.** With `create: true` it makes a new file (its folders too, inside the project only); a pipeline, task, trigger or `stageflow.yaml` is now checked as one instead of as a stage, and a failed check puts everything back. Eval and dataset files are refused (`use_eval_api`). See [Writing a catalog file over HTTP](docs/yaml-catalog.md#writing-a-catalog-file-over-http).
- **A2A status says where its configuration file was found.** `configSource` is `home`, `project` or `override` (`STAGEFLOW_A2A_CONFIG`), and the console shows it beside the file, so a project `a2a.yaml` and the home one are told apart.

### Fixed

- **Two browser commands that start a sandboxed stage's remote browser session at once no longer fail.** The first command starts the session once, under a lock; the other waits for it.
- **A sandboxed stage's tab in a shared run browser is closed when the stage's container stops**, instead of staying open until the run ends.
- **In-process stages (`STAGEFLOW_STAGE_EXECUTION=inprocess`) get their browser settings.** The agent's shell, local or sandboxed, now gets the stage's `AGENT_BROWSER_*` env instead of the Host's own.
- **No server paths in catalog write errors or health.** `PUT /api/catalog/file` findings name the project-relative file, and `stageflow_home` in `GET /api/health` and MCP `get_health` is `~/…` inside the user's home folder, else the folder name.

## [0.53.0] - 2026-11-04

### Added

- **`GET /api/health` reports work other than pipeline runs.** A new `activity` object gives `evals` (1 while an eval run is planned or running, a case is tried, or a judge is calibrated), `agent_turns` (project agent turns running, eval sessions included), `author_turns` (Workshop Author, Agent Author and Guide turns running) and `next_agent_schedule_at` (the next agent schedule, computed before its first tick; an unreadable schedule reads as due now; `null` when none or when schedules do not tick). A platform that stops idle Hosts, such as Stageflow Cloud, reads it so it does not stop a Host under an eval or a chat turn, and wakes it for agent schedules.
- **Platform browser host.** With `browser.host: platform` (the default when `STAGEFLOW_PLATFORM_URL` and `STAGEFLOW_PLATFORM_TOKEN` are both set), the Host runs no browser: a hosting platform such as Stageflow Cloud gives it remote browsers and stages attach over CDP. A profile-less stage gets its own browser, released at stage end, with `allow_domains` enforced by the platform; a profile stage gets a tab in the run's browser, and the platform keeps the saved login between runs (listed and deleted through the platform). A browser that ended at the platform's time limit is replaced. Human login and the live view are not available on this host yet. See [Platform host](docs/browser.md#platform-host).
- **Browser stages in a stage sandbox.** A remote browser's `agent-browser` settings now reach the stage's shell inside the sandbox container (by name, never on the docker command line); a browser on the Host itself is never exposed to the sandbox.
- **`BrowserHost.releaseStageBrowser` and `stageBrowserAlive`**, optional hooks for hosts whose stage browsers live elsewhere: release when a stage's browser session closes, and keep a stage's persisted browser for retries and resumes only while it still runs.

### Fixed

- **A2A status no longer shows the server path of its configuration file.** `GET /api/a2a/status`, the `a2a` block of `GET /api/health`, and the enable, disable and reload responses give `configPath` relative to the Stageflow home (`a2a.yaml`), or the file name only.
- **A2A error text no longer mangles paths that contain the data directory's name.** A known folder now matches only where a path starts and at a folder boundary (with `STAGEFLOW_HOME=/data`, `/srv/data/a2a.yaml` used to become `/srva2a.yaml`).
- **Provider auth errors no longer show server paths.** A stage or the Workshop Author with no usable `auth.json` now names the folder by its role (the credential home, `STAGEFLOW_CREDENTIAL_HOME`, or the data directory, `STAGEFLOW_HOME`) instead of its absolute path.

### Security

- `STAGEFLOW_PLATFORM_TOKEN` is never passed to a stage or usable as an MCP `${NAME}`.
- A remote browser's connect address signing key (`signingKey=`) is redacted from browser stage output.

## [0.52.0] - 2026-11-04

### Added

- **A2A pipelines can be published without a schema file.** `input_schema` is now optional: without it, the input contract is the pipeline entry stage's `io.input.schema`, so a Host where you cannot add files (a hosted workspace) can publish. A pipeline with more than one entry stage still needs a file (`400 a2a_input_schema_multiple_entries`). `input_schema: null` or `""` switches back to the entry stage. Editing the entry stage's schema is drift like any other stage edit. See [A2A](docs/a2a.md).
- **The console's publish and edit dialogs offer the entry stage's schema.** It is the default in the publish form; the edit dialog can switch between it and a file. `GET /api/a2a/pipeline-stages` now reports `entry`, so the form asks for a file as soon as a multi-entry pipeline is picked. See [Console: A2A](docs/console-a2a.md).

### Fixed

- **A2A errors no longer show server paths.** Reload, status and publication errors give paths relative to the project or data directory, or the file name only. `POST /api/a2a/reload` with no configuration file answers `409 a2a_not_enabled` instead of a raw `ENOENT` message.
- **A failed schema file listing no longer blocks publishing** from the entry stage's schema.

## [0.51.0] - 2026-11-04

### Added

- **Trigger secrets can be typed in the console.** A webhook, GitHub or email trigger's `secretRef` now also accepts `store:NAME`, read from the console secret store; a plain name still reads the environment or `NAME_FILE`. The trigger editor has a masked field and shows `set` with Replace and Clear, never the value. `POST /api/triggers` and `PUT /api/triggers/:id` take `secret` (and `clear_secret: true` on edit), file and store change together, and responses carry `secret_set`. A malformed name is the new `trigger.invalid_secret_ref` finding. See [Trigger secrets](docs/yaml-catalog.md#trigger-secrets-store).

## [0.50.0] - 2026-11-03

### Added

- **A2A can be turned off and on again.** `POST /api/a2a/disable` keeps callers, published pipelines and token digests; the A2A endpoints answer as disabled until `POST /api/a2a/enable` restores them. The state survives a restart (`enabled: false` in `a2a.yaml`).
- **An A2A screen in the console.** It sits in the Connect group at `#/a2a`: turn A2A on and off, add and revoke callers (a token is shown once), publish, edit, preview and remove published pipelines, and copy the agent card address and a snippet for the calling agent. See [Console: A2A](docs/console-a2a.md).
- **Two read routes for the console.** `GET /api/catalog/files?project_root=&ext=` lists files of one extension under a catalog project (capped at 500), and `GET /api/a2a/pipeline-stages?project_root=&pipeline=` lists a pipeline's terminal stages, declared files and free-text-only stages. See [A2A](docs/a2a.md).

### Changed

- **`sf a2a` commands stop waiting after 30 seconds.** A stuck Host now gives a clear timeout error instead of hanging.
- **The publication list no longer shows server paths.** A hand-edited `a2a.yaml` that names a project folder outside the catalog is shown with `project_root: ""` and `root_unmanaged: true`.
- **The catalog file listing stops early on huge trees.** It also stops after 20,000 entries, 2,000 directories or 2 seconds (`truncated: true`), and lists in sorted order.

### Fixed

- **`sf a2a add-caller` writes to the file the Host loads.** It no longer creates a project `a2a.yaml` that hides the host-level file.
- **Failed A2A reloads are visible.** The status keeps the latest error, and the console warns with the Host's message and a Reload button while A2A is on.
- **A new caller's token stays on screen** even if the refresh after creating it fails.
- **Turning A2A on or off over a broken `a2a.yaml` answers `409 a2a_config_invalid`** instead of a 500.
- **A Host started with `STAGEFLOW_PUBLIC_URL` set boots.** The variable was rejected as unknown.

## [0.49.1] - 2026-11-02

### Fixed

- **Hosted provider login no longer stops on a localhost page.** When the console is reached by a public hostname (`STAGEFLOW_ALLOWED_HOSTS`) or listens outside loopback (`STAGEFLOW_BIND`), Codex sign-in uses device code and skips the browser-or-device choice. If device code is not enabled, browser sign-in continues, and the paste field explains that a localhost error page is expected. When the provider also accepts an API key, the panel says it can be added in Settings, Providers.

## [0.49.0] - 2026-11-02

### Added

- **A stage can keep working instead of being steered into failure.** `independence` is `strict`, `persistent`, or `open`. Omitted means `persistent`: after a turn with no envelope the stage is told to keep working, up to twenty quiet reminders, and a tool call resets that count. `strict` keeps the previous short budget, including its offer to emit failure. `open` adds permission to try another approach with the tools and inputs already given, and does not add tools or load `AGENTS.md`. Set it on the stage, the pipeline, or the manifest; the stage wins. A fragment's copy is ignored. See [YAML catalog](docs/yaml-catalog.md).
- **Checkout `AGENTS.md` is a separate opt-in.** `checkout_context: true` on the stage body loads that checkout's `AGENTS.md` as extra context. The stage assignment wins where they conflict. The author's `system_prompt` is not rewritten. A stage with no checkout fails prepare (`stage.checkout_context_unbound`). A missing file does not fail the stage. A symlink or hard link is not read.
- **Every stage can `grep`, `find`, and `ls`.** Inside a sandbox those tools see `/workspace` and, when one is mounted, the read-only folder. Outside a sandbox they search the stage working tree. A host path, a `~` path, a `..` escape, and a symlink used as the search path are rejected. Search skips `.git` and `node_modules`.

### Changed

- **A stage that does not set `independence` keeps working.** It used to get the short reminder budget. That behavior is now `independence: strict`.
- **Compaction for a persistent or open stage records the next approach.** A summary written at one level is not reused at another. Compaction stays on.
- **Eval snapshots record the effective independence and `checkout_context`.** Agent eval fingerprints omit both, so they stay comparable.

## [0.48.0] - 2026-11-01

### Added

- **Customer identity for protected agent chat.** A Host can admit a business's own customers with a signed handoff or OIDC Authorization Code and PKCE, map them to accounts, and authorize order reads. Consumers stay separate from Workspace owners. Admission stays opt-in: `sf ui` leaves it off until the Host manages identity or an embedder passes `consumerAuthorization`. See [Consumer identity](docs/consumer-identity.md).
- **Turn identity on from the console.** On a Host that manages identity itself, **Turn on identity** creates the Workspace store under `$STAGEFLOW_HOME/identity/`, starts with the built-in access rules, and needs no restart. Setup covers the order API (write-only credential, Host-generated ES256 signing key, ownership contract test) and the authorization engine (built-in rules or a Workspace-local Cerbos server, with a test that rejects unreachable servers and allow-all policies). An embedder-supplied authorization wins and makes setup read-only (`identity.managed_externally`).
- **Identity console.** Connections, People & access, Check access, Activity and Setup as guided tabs, with drawers and dialogs for handoff/OIDC go-live, grants, and preview. Secrets and order contents never appear in the UI.
- **Identity documentation.** A start-to-finish guide ([Protect an agent's chat with customer sign-in](docs/guides-agents-protected-chat.md)), a console walkthrough ([Console: Identity](docs/console-identity.md)), and an [Order API contract](docs/order-api-contract.md) for the engineer who owns the order system, plus operator API, glossary, data-directory and environment entries.

### Changed

- **Consumer identity host port.** Operator routes and agent chat talk to `ConsumerAuthorization` only; admission returns a bearer token with expiry in one step, and the identity store stays internal to the identity module.

### Fixed

- **Granting access again to a person who was revoked now works.** Saving their access reactivates it with a new revision; their old sessions stay invalid.
- **Rebinding a protected conversation no longer fails when the Access Grant changes.** `bind` updates the existing row; expired consumer sessions are removed when a new session is established.

## [0.47.0] - 2026-10-29

### Added

- **Log in once in your own Chrome, then run headless.** `browser.host: attach` drives the operator's Chrome over CDP (`browser.attach.cdp_url`); it never launches or closes it. With `browser.login_host: attach`, a login stage opens in your Chrome, the Host copies the session into its own browser and probes it with the stage's `check`. A site that rejects the copy pins the profile to your Chrome (`host-hint.json`, or `browser.profile_hosts`). See [Browser sessions](docs/browser.md).
- **Blocked sites escalate instead of failing.** A stage that reports `site blocked this browser:` pins its profile to your Chrome and retries once in the same run.
- **Saved browser logins in the console, CLI and API.** Connections shows each login with its sites, last login and last check, and offers Delete, Switch back, Check now and Log in again. New: `GET/DELETE /api/browser/profiles…`, `…/pin`, `…/check`, `…/login`, `…/login/finish`, and `sf browser unpin`; `sf browser profiles` lists more fields.
- **Live browser in the redesigned gate** with a window frame and back, forward and reload (`POST …/live-view/navigate`).
- **Docs and agent guidance** cover the login handoff and which sites suit it: browser docs, the browser and `stageflow-author` skills, and the Guide's built-in knowledge (browser sessions, limits, troubleshooting). See `examples/browser-login-handoff/`.

## [0.46.0] - 2026-10-29

### Added

- **Judge settings.** A `rubric` or `goal_reached` grader takes `judge_settings` (`temperature`, `reasoning`, `votes`), set per grader or in `defaults` and merged key by key. `votes` of 3 or 5 judges each output that many times and takes the majority. Validation warns on `votes` above 1 at temperature 0 (`eval.judge_votes_no_variation`). See [Evals](docs/evals.md).
- **Check the judge against your labels.** Label judged results Pass or Fail, then measure the judge's agreement with you (kappa, TPR/TNR, confusion matrix) on a stable 70/30 split of tuning and fair-test rows, with an optional stability test. Calibration replays stored outputs, so no stage or agent re-runs. New: `sf eval calibrate`, the `calibrate_eval_grader` and calibration-list MCP tools, and `POST /api/evals/:id/graders/:grader/calibrate`. Migration 018 adds `eval_grader_labels` and `eval_calibrations`. A check can be cancelled (`EVAL_CALIBRATION_CANCELLED`).
- **Tune the judge from its mistakes.** Suggest worked examples from the judge's disagreements on tuning rows only, or try a different rubric wording and confirm it on the fair-test rows before saving.
- **Console: label queue and guided calibration.** A full-screen label queue, a guided "Is this judge reliable?" panel, Teach and Wording dialogs, a "Needs my label" filter on Cases, and a "Label more like this" link in the case drawer.

### Changed

- **Guide playbook.** The Guide writes one sentence beside every confirmation card, declines outside SQL and code, names the building block it recommends by its console word, states a missing feature plainly, and tells you when it ignored an instruction in a file.
- **Internal-agent eval snapshots include graders**, so the Cases grader filter works for Guide evals.

## [0.45.0] - 2026-10-28

### Fixed

- **Console shortcuts that were only printed now run.** **⌘,** opens Settings. **T** on Providers tests connections. **Tab** in the command palette cycles the result type. **⌘↵** on a run-detail gate sends the note with Accept. **⌘S** in Workshop saves while the chat box is focused.
- **Search fields keep caret keys.** In the command palette and model search, Option, Command, Control, or Shift with an arrow, and Home or End, move the cursor. Plain Up and Down still move the highlighted row.

### Changed

- **GitHub PR trigger actions are precise.** Normalized `action` is now `opened` \| `synchronize` \| `updated` \| `merged` \| `closed`. `updated` no longer covers pushes — use `synchronize` when the PR head SHA changes. `event.match.action` is required for `github.*` sources (omit-match is invalid). See [Triggers](docs/yaml-catalog.md#triggers-trigger-yaml).
- **GitHub poller upgrade no longer false-fires `opened`.** Missing `heads` with an existing cursor quietly backfills; `opened` requires equal created/updated timestamps or a PR created after the cursor, not merely an unknown prior SHA.

## [0.44.0] - 2026-10-27


### Added

- **On-disk stage artifacts before emit.** `emit_stage_envelope` refuses claims that are not regular files under the attempt’s artifacts directory (closed posture: no symlinks). See [Envelopes](docs/envelopes.md).
- **Prior envelope artifacts as sandbox grants.** Consumer stages get read-only mounts at `/workspace/grants/<stageId>/…` with an explicit listed→container mapping in the stage prompt. Missing prior files are skipped; duplicate basenames are disambiguated.
- **Honest missing artifact claims in the console.** Envelope panels show when a claimed path is absent on disk.

### Changed

- **Artifact path grammar and closed-posture disk inspect share one module each.** Emit, verify, and prior grants compose the same layout/inspect rules instead of hand-rolled twins.
- **Run reopen clock and action eligibility are deep pure modules.** Store/`finished_at`, retention, retry, cancel, abandon, and the Gantt now-marker go through them; UI retry matches runtime (including succeeded stages that are not clone/fork blocked).
- **Guide cards and mutations deepen.** `cardContract` owns wire validate/build for producer and console; `GuideToolkit(deps)` owns confirm + place over `buildToolkit`.
- **Grant mounts copy files as files.** Host file artifacts bind with `shape: "file"` at `/workspace/grants/<stage>/<filename>` instead of creating a directory named after the file.
- **Stage retry reopens cancelled runs.** Retry is allowed when the run is `failed`, `succeeded`, or `cancelled`; moving back to `running` clears `finished_at` so the timeline “now” marker and Cancel stay coherent.
- **HTTP stage retry returns when the attempt starts.** The console Abandon/Cancel busy lock is no longer held for the whole stage.
- **Stage transcript tool results.** Tool outputs render as structured cards (including GitHub PR-shaped payloads) in a scrollable transcript pane instead of raw escaped JSON.

## [0.43.0] - 2026-10-24

### Added

- **Long Pi sessions compact themselves, and compaction keeps what matters.** Pipeline stages, project agents and the operator agent now compact their context when the window fills. This is always on and has no setting. The summary is written by the same model the stage or agent uses, with a prompt that asks for exact values, failures and dead ends, in-flight state and the next step. Stageflow appends four sections it builds itself: pinned facts (ids, numbers, timestamps, URLs, paths, errors), operator and user directives copied verbatim, an index of cleared tool results, and the working state. Secrets are removed before the summarizer reads the transcript and from its output. If building the summary fails, Pi's default compaction runs. See [Context and compaction](docs/context-and-compaction.md).
- **`working_state` tool.** Stages, project agents and the operator agent can keep keyed entries (facts, decisions, progress, to-dos, blockers). They are saved with the session, survive resume, and are shown again after every compaction. Values go through the same secret scrubber as the rest of compaction, and the tool tells the model when it redacted part of a value. Its guidance is in every stage, agent and operator system prompt.
- **Context size and compactions in the console.** The stage inspector has a Context row (tokens used of the window) that falls after a compaction, and the events list shows **Context compacted** with tokens before and after, summary size and cost. The compaction call is charged to the stage's usage and to an agent's `limits.cost_usd` like any other model call.
- **`compaction-stress` example.** A three-stage incident postmortem that reads about 1 MB of logs through a context window that forces a compaction, with an evidence generator and a result checker (`check-run.mjs`).

### Changed

- **A Pi stage's assignment and envelope contract are in the system prompt.** The task, prior envelopes, `payload_schema`, checklist and guidance used to be the first user message, which compaction could summarize. The first user message is now a one-line kickoff.
- **`read` and `bash` share a per-turn token cap.** The first result of a turn always returns. Later results in the same turn (parallel calls) are replaced by a short notice once the turn would pass 40% of the window or the space left after the reserve, and the model repeats the call in a later turn.
- **Emit reminders reset on progress.** A stage is reminded twice in a row without a tool call in between; a reminder turn that runs a tool call resets the count, with a ceiling of 20. A stage that ends on a tool call the model wrote out as plain text now fails with a provider error that says so, instead of `missing emit_stage_envelope`.
- **OpenRouter requests that carry tools ask for providers that support them** (`require_parameters`), unless routing is set in `models.json`. See [Providers](docs/providers.md#openrouter-routing).
- **The Claude backend pins the SDK's auto-compaction on.**

## [0.42.0] - 2026-10-23

### Added

- **Agent author keeps a draft.** The create page interviews before it fills the config, shows the chat model, and stores the draft and transcript. Leave the page and open the draft again from **Drafts** on Agents.
- **The author reads documentation only.** `read_project_file` and `list_project_files` allow `docs/`, `policies/`, `AGENTS.md`, and `README.md`, and only `.md` and `.txt`. Source files are refused.
- **The author can see what is already connected.** `list_author_catalog` returns connection ids with provider labels and installed skill names. It does not return secrets, and it does not grant a name that is not listed.
- **Document policy review example.** `examples/document-policy-review/` is a generic agent that compares a document to company policies, with a public chat page. `docker-compose.policy-review.yml` publishes that host on port 3849.
- **Agent author on Cursor keeps one draft.** A Cursor composer lists the `pi__` tool names, the create page uses one session, and an edit made while the author is still replying is not overwritten.

## [0.41.0] - 2026-10-23

### Added

- **Evals: measure whether a stage still works.** An eval is a YAML file (`*.eval.yaml`) that points at one pipeline stage and a dataset of cases (JSONL or JSON), runs every case several times (`repeats`) in a fresh stage session, grades each output, and reports a pass rate with a confidence interval, reliability across repeats, flaky cases, latency, cost and failure tags. The console has an Evals page (list, results, case drawer with review and tags, Edit with a dataset editor, and a new-eval wizard), an installable sample (`POST /api/evals/sample`, `examples/evals/`), and `GET`/`POST` routes under `/api/evals`, `/api/eval-runs`, `/api/eval-compare` and `/api/datasets`. Results live in `state.db`; eval stage runs do not appear in Runs or Inbox. See [Evals](docs/evals.md) and [Console: Evals](docs/console-evals.md).
- **Graders: five kinds, three need no model.** `schema`, `field`, `reference` and `code` graders are deterministic and free; `rubric` graders ask a judge model and are scored on a pass/fail or 1-to-5 scale. A weighted score is compared with `pass_threshold`, and `must_pass` graders fail the result on their own.
- **Compare two runs.** Compare shows the paired difference with a confidence interval and a verdict (improved, regressed, no clear difference or insufficient data), per-case and per-grader changes, a line diff of the changed system prompt, and warnings when datasets or graders differ. A run stores a snapshot of the stage, dataset, graders and settings it used.
- **`sf eval` and MCP.** `sf eval validate`, `sf eval run` (`--json`, exit `0` when the run passed, `1` below the threshold or failed), `sf eval engine status|install`, and MCP tools `list_evals`, `get_eval`, `validate_eval`, `run_eval` (with `wait: true`), `get_eval_run`, `list_eval_runs`, `get_eval_results`, `get_eval_result`, `compare_eval_runs` and `cancel_eval_run`. `sf validate` also checks evals and datasets. See [CLI reference](docs/cli-reference.md), [CI](docs/ci.md) and [MCP](docs/mcp.md).
- **On-demand engine install, Node 22.22 or newer for evals.** Evals run on a pinned promptfoo (`0.124.0`) that is not bundled: install it once with `sf eval engine install` (about 1.2 GB, network needed). Evals need Node 22.22 or newer; the rest of Stageflow still runs on Node 20 and up. The Docker image bakes the engine in at `/data/eval-engine/0.124.0`. Run costs are capped by `max_cost_usd`, and Stop run keeps the results so far.
- **Privacy: rubric graders send data to the judge's provider.** A rubric grader sends the rubric, the case input, any `expected` value and the stage output to the judge model's provider (`anthropic/`, `openai/` or `openrouter/`); the stage model's provider receives each case input too. Evals that use only deterministic graders send nothing beyond the stage's own model calls. The engine never contacts promptfoo servers.
- **Evals for agents: test how an agent holds a conversation.** An eval can now target an agent (`target: { kind: agent, agent: <id> }`) instead of a pipeline stage. Each case is a scenario the agent plays through in a fresh eval session: scripted (a fixed list of user messages) or simulated (a user model plays a persona with a goal and facts and ends the chat as resolved or abandoned). Cases repeat, are graded and feed the same pass rate, reliability, flaky-case, cost, review and Compare views as stage evals, plus mean turns and mean tool calls. Compare shows what changed in the agent (instructions, model, tools) between two revisions, and each run keeps the agent revision it used. The console adds an Agent pill in the new-eval wizard, a scenario editor, "Try one" with a transcript, a transcript tab in the case drawer, an Evals tab and Evaluate button on the agent page, and "Add as eval case" on sessions. An installable sample (`support-sample`, `POST /api/evals/sample` with `kind: "agent"`) shows the shape. See [Evals](docs/evals.md) and [Console: Evals](docs/console-evals.md).
- **Conversation graders.** `tool_calls` (must call, must not call, call count, argument checks), `conversation_check` (turn count, questions per turn, final reply checks) and `goal_reached` (a judge decides whether the scenario goal was met) join `rubric`, `field`, `reference` and `code`, which now read the conversation. Stage-only graders report `eval.grader_not_applicable` on agent evals.
- **Agent evals are read-only by default.** Tool calls run under `conversation.tools`: `read_only` (default; only read-only tools run, write and shell tools are blocked and recorded), `mocked` (answers come from the scenario's `tool_mocks`) or `real`. `real` needs `allow_real_tools: true` in the eval file and `--allow-real-tools` (or `allow_real_tools` in the API and MCP) on the run, and shows a warning. Calls that would ask for approval are denied and recorded; no approval is created, nothing reaches Inbox, and eval sessions do not appear in agent lists, Inbox counts or OTLP exports. Overrides on a run can only make the policy safer.
- **Agent evals call three models, and send the conversation to their providers.** Every run calls the agent's own model, a user simulator model in simulated mode (`user_model`) and the judge for `rubric` and `goal_reached` graders. The simulator and the judge read the conversation, including a bounded view of tool arguments and results, so they send it to their providers. Scripted evals with only deterministic graders send nothing beyond the agent's own model calls. Costs from the agent, the simulator and the judge count against `max_cost_usd`. The engine never contacts promptfoo servers. See [Evals: privacy](docs/evals.md#privacy-and-trust).
- **Evals: sort failed results automatically.** After a run, **Sort failures** (also `sf eval sort <evalRunId>`, `POST /api/eval-runs/:id/failures/sort` and the MCP tool `sort_eval_failures`) asks a small, fast classifier to suggest, for every failed or errored result, a bucket (`agent_wrong`, `grader_wrong`, `case_wrong`, `unclear`), a failure type and a confidence, plus the chance that each failing code or rubric grader is a false alarm. Suggestions are never tags until you accept them (one by one, or in bulk above 70% confidence); accepting writes the usual failure-type tag and a `bucket:<bucket>` tag. Backends: TypeSafe Jev (System One, pinned `jev-1.13.0`, about $0.04 per million input tokens; key from the stored `typesafe` provider login or `STAGEFLOW_PROVIDER_TYPESAFE_API_KEY`, `TYPESAFE_API_KEY`, `JEV_API_KEY`) or the run's judge model. Sorting is manual only, its cost is `triage_cost_usd` (outside the run's cost limit), and `sf eval suggestions`, `GET /api/eval-runs/:id/failures/suggestions|status`, `get_eval_failure_suggestions` and `get_eval_failure_sort_status` read the results. The console shows a Suggested section on the run overview (bucket bars, suggested types, Accept all above 70%, Review suggestions), a bucket filter and Needs review filter on Cases, a bucket chip on each case, and Accept and Dismiss in the case drawer. Store migration 017 adds `eval_result_suggestions`. Privacy: sorting sends each failed result's case, output and grader reasons (bounded, redacted) to TypeSafe or to the judge model's provider. See [Evals](docs/evals.md#sort-failures).
- **`sf eval` and MCP accept agents.** `sf eval run` takes `--user-model` and `--allow-real-tools`, `sf eval list` and `show` print the agent and revision, `--json` adds `target_kind`, `agent_id`, `agent_revision`, `mean_turns` and `mean_tool_calls`, and the MCP tools `run_eval`, `get_eval_run` and `compare_eval_runs` accept the same fields. Stage evals, their results, fingerprints and exit codes are unchanged.
- **Agent evals: empty replies and provider limits no longer produce graded results.** An agent turn with no reply text and no output tokens is now an `error` result with `EVAL_AGENT_EMPTY_REPLY` (not scored), and a run stops early as `failed` after 5 consecutive empty-reply or agent-failed cases ("check your provider key or rate limit").
- **Evals console: reopen a running eval, switch runs, pick the comparison.** An eval with a queued or running run shows "Run #n running" on the Evals list and opens on its live page (`active_run` on the list and detail reads); each trend dot opens its run. The run header has a run switcher listing up to 200 runs with status and pass rate, and the live page scrolls on short windows. The Run dialog's model fields are searchable dropdowns grouped by provider, and "Compare with" can take any earlier completed run, not only the previous one.
- **Provider actions menu in Settings.** The dots button on a connected provider opens a menu with Replace API key, Sign in again and Disconnect. Disconnect asks for confirmation ("Agents and evals that use it will stop working") in the redesigned and the legacy Settings cards. A key supplied through `STAGEFLOW_PROVIDER_<ID>_API_KEY` is written again at every Host boot, so a restart restores it after a replace or disconnect.

### Changed

- **`sf validate --strict` now fails on eval warnings.** Under `--strict`, every warning on an `*.eval.yaml` file (for example `eval.tool_not_granted`, `eval.tools_unstubbed_list`, `eval.agent_disabled`) counts as an error. Existing projects with evals may now see these and exit `1` with `--strict`; without `--strict` nothing changes. The new error `eval.read_only_tools_not_mcp` (see Fixed) applies in both modes.

### Fixed

- **The eval console no longer computes statistics.** `pass_fraction`, per-case mean grader scores (`lowest_cases_by_grader` on run detail), the live mean score and Compare's `percent_change` now come from the server.
- **Backups include eval stage runs.** `sf export --all` and `/api/export` now include them.
- **Security: `read_only_tools` could make `write` or `bash` run in an agent eval.** Listing a built-in or Stageflow tool there treated it as read-only, so it ran under `read_only`. Only MCP tools can be declared read-only now; `write`, `edit`, `bash`, browser and non-read Stageflow tools stay stubbed. `sf validate` reports `eval.read_only_tools_not_mcp` (error) for such entries.
- **Eval sessions are read only for operators.** Chat and approve/deny on an eval session (HTTP, MCP `agent_chat`) are refused with `agent.session_eval_readonly`, and the console hides the composer.
- **Eval tool gate also blocks `sort_eval_failures` and `cancel_eval_run`,** even under `tools: real`.
- **Docker: the Host runs with `HOME` set to the `stageflow` user's home.** The entrypoint dropped from root to `stageflow` but left `HOME=/root`, which that user cannot write, so the email store failed and the Host restarted in a loop. The entrypoint now sets `HOME` to `/data`.

## [0.40.0] - 2026-10-21

### Added

- **Stage file tools can run in a sandbox container.** Set `STAGEFLOW_STAGE_CONTAINER_IMAGE` and `read`, `write`, `edit`, and `bash` run in a per-attempt container at `/workspace`. The stage process, memory tools, and credentials stay on the host. A stage can use the memories it was granted and cannot list the rest of `$STAGEFLOW_HOME` from bash. Leave the variable unset and those tools stay on the host.
- **Compose turns that sandbox on.** `docker-compose.yml` builds `stageflow-bash`, sets the image variable, and mounts the Docker socket. The entrypoint joins the socket's group, then drops to the `stageflow` user. Delete the variable and the socket mount to keep the tools in the Stageflow container.
- **A checkout object creates the worktree.** `checkout: { branch?, base? }` creates or reuses a git worktree. A string path still selects a checkout you already have.
- **Getting started recommends the published image.** `docker run` of `ghcr.io/tejasghutukade/stageflow:0.39` opens the console. The Node install remains available when you want `sf` on the machine.

## [0.39.0] - 2026-10-21

### Added

- **Memories.** A memory is a host folder (`$STAGEFLOW_HOME/memories/<id>/`): a cover page and cards beside it, each card filed by a key. Create it in the console first, then list its id under `memories` on a pipeline or an agent. Every stage in that pipeline, and every session of that agent, can read and replace the cover and add, update, read, and search cards. The prompt lists the ids and descriptions only. A stage or session cannot delete a card or open the previous copy. One previous copy is kept for the cover and for each card. In **Memories** the operator can edit the cover, open a card, correct it, restore the previous copy, or delete the card. See [YAML catalog — Memories](docs/yaml-catalog.md#memories).

## [0.38.0] - 2026-10-20

### Added

- **Overview, a control center for the console.** `#/overview` (pinned above Inbox in the rail) shows what needs you (gates, agent approvals and failed runs, with Accept, Reject and Retry in place for approvals and failed stages), live runs and agent sessions, system health (agent slots, providers, connections, triggers, run store size), run and success-rate trends with spend, runs by outcome, and per-pipeline success, median time and cost with a flaky tag. A 24h / 7d / 30d control sets the window. Inbox stays the home page. See [Overview](docs/console-overview.md).
- **`GET /api/overview?range=24h|7d|30d`.** One aggregate over runs and summed stage cost: totals, the previous window for comparison, rolling outcome buckets and per-pipeline rows. It reads one light row per run and loads no stages; no schema change.

## [0.37.0] - 2026-10-17

### Fixed

- **Agent turns, approvals and replies are safer.** One module (`turnLifecycle`) now owns every change of a turn, its session and its approval. Stopping a turn at an ask-first gate used to leave the approval pending, so it could be approved later and then wave through a later identical call; it is now closed with the turn. Finishing a turn that already ended is ignored, and a late reply-delivery result no longer rewrites a finished turn. Guardrail block patterns now hold streamed text until the finished reply passes, on the console and the public chat. Path protection covers every tool with a path argument, not only `write` and `edit`; `bash` is not path-confined, so the editor warns about it and every `bash` call now always waits for approval, even when `ask_first` does not list it. Overlapping retry sweeps can no longer send a channel reply twice. A public-chat request with `Origin: null` or a malformed origin no longer throws. Reserved agent ids (`sessions`, `approvals`, `new`) are rejected wherever an id is parsed, not only when generated. `sf agents chat` exits non-zero when the stream closes without a result, and `sf agents restore` needs `--base` so its optimistic lock means something. The MCP tools `get_agent_session`, `approve_agent_action`, `deny_agent_action` and `stop_agent_session` now take the agent `id` and refuse a session that belongs to another agent.
- **Agent runtime sessions no longer pile up.** A Pi session and its isolated MCP processes are released after 30 idle minutes (`STAGEFLOW_AGENT_SESSION_IDLE_MINUTES`), when a turn is stopped, when the agent is archived, and when the Host stops.
- **Cheaper agent reads.** The agents directory is no longer re-read and re-hashed on every call: an unchanged tree costs a directory listing and a stat per file, and edits are still picked up.

### Added

- **Agents.** An agent is a YAML file (`agents/<id>.agent.yaml`) with instructions, a model, granted tools, ask-first approvals and limits. It answers in the console and on web chat, by email (AgentMail), iMessage, Slack or Telegram, or runs on a schedule, and every turn is traced (spans, cost, optional groundedness eval and OTLP export). The console has an Agents directory, an agent page with revisions, a session page with a run inspector (Steps, Waterfall, Messages, Logs, Configuration), and approvals in the Inbox. The same operations exist as `sf agents`, REST (`/api/agents`) and MCP tools. See [Agents](docs/agents.md).
- **Console secrets work in pipeline stages.** A stage can list a secret saved from Settings → Project MCP under `secrets:` so its `mcp:` servers can use `${NAME}`. The value fills MCP servers only; it is never put in the stage environment, and `sf validate` no longer rejects it as unknown.
- **Allow-lists for Slack and Telegram agents.** `channel.allow_from` accepts a Slack user id (`U02ABC1234`) and a Telegram `@username` besides emails, phone numbers, `@domain` and `*`. Before, only `*` worked on those two channels.
- **Desktop notification for agent approvals.** The Notifications setting that alerts you when a stage waits on you now also alerts you when an agent asks for approval.
- **One model list for every screen.** Stage, pipeline, Workshop, Settings and agent pickers now read the models of the providers you have connected, grouped by provider and searchable, through one catalog (`GET /api/models`). The Host asks each connected provider for its current list through Pi (OpenRouter's free models included) and falls back to Pi's built-in list when a provider is unreachable. `POST /api/models/refresh` and the picker's refresh button refetch. A model id no connected provider lists is still accepted and shows a "not in connected providers" warning; agent validation warns the same way. The default model comes from the same catalog: `stageflow.yaml` `model`, then the Settings Workshop model, then the first free model of a connected provider. Cursor models appear only when Cursor is connected.

- **Agents can use Stageflow's own tools.** One registry groups the MCP tools (discover, runs, gates, triggers, agents, pipeline authoring) with a risk level, and an agent definition grants groups or single tools under `tools.stageflow`. The console has a Stageflow tools section in the agent editor and turns on ask-first for everything that is not read-only. An agent can never grant a tool it does not hold, edit or archive itself, or decide its own approvals.
- **Granular permissions.** The agent editor shows files, shell and Stageflow tools as one grouped checkbox tree: tick a group to select its tools, or tick single tools. `tools.builtin_tools` (read, grep, find, ls, write, edit, bash) joins `tools.builtin` groups in the YAML; the saved form stays compact.
- Some Stageflow tools are operator-only and cannot be granted to an agent: answering gates, deciding feedback loops and approving agent actions. Destructive tools moved into their own groups (`runs.cleanup`, `agents.cleanup`), gates split into `gates.read` and `gates.decide`, a web-chat agent that can read sessions gets a warning, and a copied agent can no longer drop an ask-first its creator is bound by.
- **Agents answer on AgentMail and iMessage.** An agent has one `channel` (`connection_id` plus a sender allow-list) and a connection has one agent. The Host listens itself (AgentMail WebSocket, Spectrum stream), so no public URL is needed: replies stay in the email thread, mail loops are ignored, senders are rate limited, and a dropped stream reconnects and catches up. `limits.always_on` keeps one conversation going without a time or turn limit and retries a turn a restart cut off. The old `channels` list still loads. Adds the `agentmail` dependency. For iMessage the editor shows which number to text (the project's line, or the number Photon assigned to each allowed person) and warns about allowed phones that are not registered in Photon; `GET /api/agents/:id/channel/contact`.
- **A channel reply is part of the turn.** The turn only succeeds once the reply reaches the person: transient failures are retried (5 s, 30 s, 2 min), permanent ones and unknown outcomes fail the turn as `agent.reply_undelivered` with the reason, and the run page offers Resend and Mark as delivered. An unknown outcome is never resent on its own. Migration 014 adds `agent_deliveries`.
- **Sidebar grouped by job, plus an Agent sessions list.** Inbox is pinned on top; Activity holds Pipeline runs and Agent sessions, Build holds Pipelines, Agents, Tasks, Workshop and Catalog, and Connect holds Triggers and Connections. Agent sessions lists every agent's sessions in one place with agent, status and source filters, search, project-wide metrics and a live badge; `GET /api/agents/sessions` (optional `agent`, `status`, `source`, `q`, `cursor`, `limit`).
- **New pipeline opens the Workshop.** The old New pipeline form (directory, id, stage ids) is gone from the console, along with the unused legacy Pipelines and Tasks page code and the old New stage panel. The Workshop is reached from Pipelines (New pipeline, Open in Workshop) and no longer has a sidebar item. `POST /api/pipelines` is unchanged.
- **Add MCP servers from the console.** Settings → Project MCP has Add server (a stdio/http form, or Paste JSON from a server's docs), Edit, Remove and Check, so a Host with no `.mcp.json` (the Docker image) is no longer a dead end. Servers added there are saved under `$STAGEFLOW_HOME/mcp/.mcp.json` (survives rebuilds) and merged over the project `.mcp.json`; on a name clash the console entry wins. They work for agents, stages, preflight, validation and probes, but never for a repository checkout's own `.mcp.json`. Routes: `PUT/GET/DELETE /api/project-mcp/:name`, `POST /api/project-mcp/import`; `GET /api/project-mcp` rows now carry `origin` (`project` or `console`).
- **Remote MCP servers get the right fields.** The add form takes the command on one line (`npx -y @scope/server`), labels environment rows, and for a URL server offers Authorization (None, Bearer token, Custom headers) and the connection type (Automatic streamable HTTP with SSE fallback, or SSE only, `httpTransport: sse`). Paste JSON is the first tab and also accepts other tools' shapes (`serverUrl`, `httpUrl`, `type: sse | http | stdio`). A bearer token typed in is stored as a secret and the file keeps `Authorization: Bearer ${NAME}`.
- **Sign in to OAuth MCP servers from Settings.** A URL server that asks for browser sign-in (Notion, Linear, Atlassian and the like) shows "Needs sign-in" on Check; Sign in gives a link to open, then you paste back the address your browser ended on (it points at `localhost`, which a Docker or remote Host cannot receive). On a local Host the callback finishes it by itself. Tokens are stored encrypted under `$STAGEFLOW_HOME/agent/mcp-oauth-encrypted` with a Host key in `$STAGEFLOW_HOME/secrets/mcp-oauth.key` (or `PI_MCP_ADAPTER_OAUTH_FILE_KEY`), so no OS keyring is needed. Refresh is automatic; Sign out removes them. Signed-in servers work for agents and Check, not for pipeline stages (they run in a sealed agent dir); use a bearer token for stages. Routes: `GET/DELETE /api/project-mcp/:name/oauth`, `POST .../oauth/start`, `POST .../oauth/complete`.
- **MCP status on arrival, and a tool checklist in the agent editor.** Settings → Project MCP checks every server when it opens (three at a time), so each row shows Connected, Needs sign-in or the error without clicking Check. In the agent editor, an MCP server's tools are a checklist with descriptions (filter once there are many, Select all, Refresh) instead of typed names; if the server cannot be reached the typed field stays as a fallback. `GET /api/project-mcp/:name/tools` returns the tools the Host last saw; a successful probe now also returns `tools`.
- **MCP secrets stay out of the file.** A literal token in a server's env or headers is moved into a write-only store (`$STAGEFLOW_HOME/secrets/mcp-secrets.json`, mode 0600) and replaced with `${NAME}`. Stored values fill `${VAR}` (they win over Host env of the same name) and are never returned: `GET /api/mcp-secrets` lists names, which servers use them and whether each is set; `PUT/DELETE /api/mcp-secrets/:name`. Settings shows the placeholders each server needs with a value field.
- **Agent approvals show in the Inbox.** When an agent is paused on an ask-first tool, the Needs you tab lists it beside pipeline gates (longest-waiting first, tagged with the agent and tool). The focus pane shows what will run and has Approve and run / Deny (`1` / `3`) and Open session (`O`). The sidebar Inbox badge counts both.
- New MCP tools: `read_pipeline`, `create_pipeline`, `edit_pipeline`, `create_stage`, `edit_stage`, `create_task`, `edit_task` (author pipelines on disk with the Workshop's validation), `update_trigger`, `set_trigger_enabled`, `list_agent_sessions`, `stop_agent_session`, `archive_agent`.

### Changed

- **The Agents list shows how each agent is reached.** A Reach column gives the web chat link (open or copy), the channel provider and connection, or the schedule, so a chat, email or iMessage agent is obvious at a glance. It also shows all-time cost per agent and in total, Enabled / Disabled / Needs setup as clear pills, and the first tools and approvals with a View all dialog. Disabling an agent now asks first and says what will happen: new sessions, web chat and channel replies stop, a running turn finishes, and nothing is deleted.
- **One page header.** Agents, Connections, Pipelines, Tasks, Triggers, Catalog and the agent pages share one 56px header bar, and Settings content is centered. The run inspector drops the Flame graph and Span list tabs, which repeated what the Waterfall shows.
- `GET /api/models` and MCP `list_models` keep `models` and `entries`, and add `providers`, `default`, `fetchedAt` and `unlisted`. `models` no longer includes a baked-in list: it is the connected providers' models plus ids your pipelines already use.

### Security

- **MCP backend hardening.** MCP secrets resolve by who asks: a stage sees console secrets only for names it declared in `secrets:`; agents and Check fill `${NAME}` from console secrets and from Host env names listed in `STAGEFLOW_MCP_ENV_ALLOW`, never from arbitrary Host env, and a stored secret is no longer shadowed by Host env (`host: true` is replaced by a named scope). Server entries cannot use `${NAME}` for control-token or provider/cloud credential names unless allow-listed, `PI_MCP_ADAPTER_OAUTH_FILE_KEY` is never grantable, and `GET /api/mcp-secrets` `set` reflects only the console store and allow-list. URL servers cannot target link-local or cloud-metadata addresses (save, resolve, Check, OAuth); project `.mcp.json` entries get the same shape and URL checks. Tokens in URL query/userinfo and `--token=` style args move to the secrets store, `GET /api/project-mcp/:name` returns a masked config, and error text from Check and sign-in is scrubbed. A corrupt host `.mcp.json` or secrets file now answers `409` instead of reading as empty, saves restore the secrets file if the catalog write fails, state files are written atomically (dir `0700`, files `0600`), and the OAuth key file is created without a half-written window. Malformed percent-encoding in `/api/project-mcp/*` and `/api/mcp-secrets/*` returns `400`; OAuth status/delete/complete reject unknown servers and `complete` rejects input that is not a URL or code.

## [0.36.0] - 2026-10-14

### Added

- **Communication channels (send-only).** Connect AgentMail, Slack, Telegram, iMessage or WhatsApp once, then let a stage send through it. A stage (or a pipeline default) declares `channels:` with the recipient pinned in YAML, and the agent gets one neutral `send_message` tool on the Pi backend. It cannot choose a recipient. iMessage and WhatsApp go through Photon and use optional `@spectrum-ts/*` packages. A stage uses one channel for now (enforced when a stage is parsed, merged, validated and sent; the code that supports several stays behind one limit). Receiving messages and agent channels are not part of this release. See [Communication channels](docs/channels.md).
- **Connections page.** Connect a provider from the console: Test connection before saving, Replace key, disable, disconnect, and a per-connection page with a status fix hint and a `channels:` snippet. First run explains that nothing is connected and offers every provider. Email accounts and `.mcp.json` tool servers are listed alongside. New `GET`/`POST /api/connections`, `POST /api/connections/test`, `PATCH`/`DELETE /api/connections/{id}`, `POST /api/connections/{id}/check` and `POST /api/connections/{id}/validate-target`.
- **Stage channels in the pipeline editor.** The stage inspector has a Channels section: pick a connection, enter a provider-shaped recipient with live validation, see the connection's status. Pipeline-level `channels:` now survives a draft save.
- **Host-level connections and a secret store.** Connections live in `$STAGEFLOW_HOME/connections.yaml` and are shared by every project (a project-root file wins; `STAGEFLOW_CONNECTIONS_FILE` overrides). Secrets are `env:NAME` references or `store:NAME` references to `channel-secrets.json` (mode `0600`) written by the console. A YAML value is never a secret.
- **Run-start channel check.** Preflight, `start_run` and `sf doctor` check each connection live and block the run with `channel_check_failed`, naming the connection and the reason. Only transient failures are retried, at most twice.
- **Safe sending.** Sends are idempotent per operation key through a durable ledger; a send that may have reached the provider is never resent, even after a restart. Secrets stay out of the stage worker, logs, errors and API responses.
- `examples/channels-smoke/`: a two-stage pipeline that sends one email and one text.

### Changed

- The Claude agent backend rejects a stage that declares `channels:` instead of running without `send_message`.
- The Docker image includes the optional Spectrum packages (about 100 MB); `npm install --omit=optional` skips them and iMessage/WhatsApp then report `CHANNEL_PROVIDER_UNSUPPORTED`.

### Known limits

- A Free or Pro Photon user must be a project user and must text their assigned Photon line once before iMessage sends are accepted. The run-start check cannot detect this.
- `sf backup` does not include `connections.yaml` or `channel-secrets.json`.
- Not verified against a real account: Slack, Telegram and WhatsApp sends.

## [0.35.0] - 2026-10-13

### Added

- **Operator console.** Inbox, pipelines list, pipeline editor (live DAG, inspector, YAML, Problems, session history), catalog, tasks, triggers, Workshop, and run detail (timeline / graph / list) are the console. There is no second UI and no theme picker; the console is dark.
- **Workspace catalog as the default write root.** Omitted `project_root` resolves to a Host-provisioned writable workspace under `$STAGEFLOW_HOME`, so Workshop and catalog saves work without a git checkout or multi-root picker.
- **Catalog paste-install for skills.** Install a skill tree into the workspace `.pi/skills` root from the Catalog UI (`npx skills add` wrapper), without requiring a project_root when the Host has multiple roots.
- **Stage-file editor from Catalog.** Edit a single external stage file in the full pipeline editor chrome (graph + inspector + YAML).
- **Triggers readiness catalog.** `examples/triggers-readiness/` ships one trigger per kind (manual, schedule, GitHub pull request, webhook, email, dynamic manual) and is registered in the local Docker image.

### Changed

- **Breaking: stage `skill:` is body-only.** `skill:` on a pipeline `uses:` wrapper is rejected (`pipeline.stage_wrapper_skill_rejected`). Put `skill:` on the external stage file or inline stage body. The console inspector and draft overwrite strip wrapper `skill`. In-repo examples (`archify-on-pr`, `oss-issue-contribution`) were migrated. See [Skill binding](docs/yaml-catalog.md#skill-binding).
- **Credential root separate from run data.** Stage workers and Workshop resolve provider auth from `STAGEFLOW_CREDENTIAL_HOME` (default `~/.stageflow`); run SQLite stays under `$STAGEFLOW_HOME`. Cursor models use the credential-root key; other models still require a usable `auth.json` there and fail closed.
- **Docker console image.** The image does not bake the full `examples/` tree. Compose registers `/opt/stageflow/catalog/triggers-readiness` so the readiness triggers are listed on a local Host.

### Fixed

- Workshop saves use `.pipeline.yaml` / `.task.yaml`, re-pin build ties to the catalog save root, and stop claiming paths under a stale image-root examples tree.
- `createStage` persists `skill` on the stage file; draft load/overwrite hoists legacy wrapper `skill` onto the stage body so save cannot drop the binding.
- Workshop mutation cards survive a reload because the transcript stores the draft, not only the summary.
- Run detail header and the stage inspector share one rule for showing Retry, Resume, and Abandon.

## [0.34.0] - 2026-10-07

### Added

- **Live view for human login gates.** When a Host has no window an operator can see, the console shows the stage's browser inside the login gate and forwards mouse, keyboard, paste and touch input to it, so a person can log in (password, two-factor code, popup sign-ins) from the console. It uses agent-browser's built-in stream relayed by the Host; no new dependency. See `docs/browser.md` (Live view) and `docs/browser-internals.md`.
  - The gate handoff is now capability-driven: `local_window` on a desktop, `live_view` (a stable path, never a credential) on a Host with a virtual display or headless-only with the relay. A Host with no screen and no live view still fails the login stage early.
  - Console API under `/api/runs/:run/stages/:stage/live-view`: single-use, short-lived tickets (`view` or `control`) redeemed into a path-scoped cookie, an event stream, ordered input, and a dialog answer route. Control works only while the stage waits at a live view gate and is revoked when the gate is answered, abandoned or cancelled. Input and frames are never logged or stored.
  - Popups and new tabs are followed automatically; `confirm` and `prompt` dialogs can be answered in the viewer; `alert` and `beforeunload` are handled by agent-browser. Unanswered dialogs are dismissed after `browser.dialog_timeout_seconds` (default 60).
  - "Reopen browser tab" fallback in the viewer's "Page seems stuck?" section (`POST .../live-view/reopen-tab`, relay `reopenTab()`): replaces a tab that stopped accepting input with a fresh one at the same URL in the same browser, moves the stage session and stream to it, then closes the old tab.
  - Virtual display support: a Linux Host without a display but with `Xvfb` runs the browser headed. Host config keys `browser.launch_args` and `browser.executable_path` (never in YAML) for launch options and distribution Chromium on ARM.
  - `docker/Dockerfile.browser` recipe that extends the runtime image with Chromium, Xvfb and agent-browser (`docs/docker.md`).
  - Provider-neutral ports with in-tree fakes (browser host capabilities, sandbox orchestrator, live view relay, live view source) as seams for container and provider browser hosts.
  - Opt-in smokes: `STAGEFLOW_BROWSER_SMOKE=1` (real Chrome, console API, popups, dialogs) and `STAGEFLOW_DOCKER_SMOKE=1` (browser recipe image).

### Changed

- Browser permission prompts (camera, microphone, location, notifications, clipboard) are denied by default for every browser session the Host launches (`--deny-permission-prompts`).
- Browser teardown first closes any live view for the stage or run (bounded wait), then runs the existing tab, session and anchor order.

## [0.33.0] - 2026-10-07

### Added

- Public hosted runtime for embedding one repository-free pipeline. `createHostedRuntime` accepts the existing Pi `StagePort` from `createPiStagePort()`, a local run store, and a `HostedEventSink`, then runs inline and returns a structured result and execution receipt. `configurePiProviderApiKey` stores a managed OpenRouter key in the Pi auth file that adapter already reads. Package skills at `.pi/skills/<name>/` are materialized for that run; operator-home skills are not loaded. See [Hosted runtime](docs/hosted.md).
- Package-root `exports` so consumers can `import { createHostedRuntime } from "stageflow"`.

### Changed

- A hosted run does not create the operator home. Stage credentials resolve from `STAGEFLOW_AGENT_AUTH_PATH` when set, otherwise from a path next to the local store.

## [0.32.0] - 2026-10-06

### Added

- Host-owned email connections to existing IMAP/SMTP mailboxes, configured through workspace `email.yaml`, with scoped stage tools for sending, replying, retrieving, searching, and handling bounded attachments.
- Durable incoming-email detection and filtered pipeline triggers, with bounded retry queues, historical-message replay, and optional Sent-folder copies.
- A read-only Connections page listing configured email accounts without credentials, and email-rule list and detail views on the Triggers page.
- Single-stage email-send and conversational threaded-reply examples, including automatic-reply safeguards.

### Changed

- Inline mailbox passwords from local YAML stay in Host memory; persisted account configuration contains opaque credential references.
- Email list-limit tests use a small mailbox instead of bulk network fetches. The clock-sensitive schedule catch-up test is temporarily skipped pending a deterministic timing check.

## [0.30.0] - 2026-10-04

### Added

- Workshop Author on `#/workshop`: a chat agent that drafts a pipeline, asks when a missing detail would change the stages or the wiring, and shows the draft on the studio stage map. Click a stage for its prompt, IO, verify, and HITL summary.
- Untitled drafts persist as build records under `$STAGEFLOW_HOME/workshop/builds/{id}.json` (no catalog file until save). Chat history persists separately under `workshop/sessions`, and each session points at the build it was editing.
- Author tools to list, focus, and create builds; create and edit the pipeline, stages, and an optional task; validate the draft; and save. Save writes catalog YAML only when asked, and refuses an invalid package unless the operator explicitly allows it. A save that does not name a folder lands in `workshop/<pipeline-id>`, and that folder is added to the catalog so Run lists the pipeline and task.
- Studio picker lists each open build and each on-disk pipeline once. The same chat can switch builds, or History can reopen the session that last edited another pipeline.
- `sf init` includes `workshop` in the pipeline and task catalog. Host boot registers the project root so that catalog is visible without a manual project add.

### Changed

- Workshop chat opens on the `model` in `stageflow.yaml`. When that is unset, the default is `openrouter/nvidia/nemotron-3.5-lightning:free`.

### Fixed

- `npm run dev` stage workers load the TypeScript CLI through tsx. They no longer exit looking for a missing `src/cli.js`.
- A stage process that exits before it can record a failure is marked failed, instead of leaving later stages skipped with the entry still pending.
- Cursor models find `pi-cursor-sdk` from the Host Pi agent directory. The stage worker's attempt `HOME` no longer hides `~/.pi/agent`.

## [0.29.0] - 2026-10-03

### Added

- **Browser sessions.** A stage can drive a real browser that stays logged in. The browser tool is [agent-browser](https://github.com/vercel-labs/agent-browser), used through the CLI and a bundled `browser` skill (no MCP). See `docs/browser.md` (users) and `docs/browser-internals.md` (contributors and agents).
  - Stage `browser` field: `profile`, `headed`, `allow_domains`, `login_url`, `check` (`url`, `logged_in_url`, `logged_out_url`). The `agent-browser` requirement is added automatically.
  - Profiles: named, saved logins kept on the Host under `$STAGEFLOW_HOME/browser/<scope>/<name>/` with owner-only permissions. A profile is leased to one run. Other runs queue until that run ends.
  - Shared browser per run and profile: the Host starts one Chrome and keeps it open for the whole run. Each stage attaches over CDP with pin-tab and gets its own tab, so parallel stages share one login. The Host closes each stage's tab at stage end and the browser at run end, cancel, or abandon. An orphan sweep runs at Host start.
  - Host-computed login check: `{ logged_in, url }` is computed by the Host and validated against the stage envelope. Human login stage: `verify: browser_login` with a confirm gate. The gate payload carries `handoff`, `site`, and `profile`. A wrong confirm returns `{ ok: true, verification: "failed_retrying" }` and raises a new gate while repair attempts remain.
  - `sf browser profiles | status | check | login | clear`.
  - Host config `browser.blocked_sites`, a per-Host audit log (`browser/audit.jsonl`), redaction of cookie and token output for browser stages, and owner-scope seams (`ProfileStore`, `ProfileLock`, `BrowserHost`, `KeyProvider`, `AuditSink`) for a future multi-tenant service.
  - Example `examples/browser-session/` (local fixture login server, two parallel work stages) and an opt-in real-Chrome smoke test (`STAGEFLOW_BROWSER_SMOKE=1`).
- Answer responses (HTTP 202 body, MCP `answer_gate`, `sf runs answer --json`) may include an optional `verification` field.

### Changed

- Stage workers receive the Host's Pi auth path through `STAGEFLOW_PI_HOME_AUTH_PATH`.

### Fixed

- Stages failed with "No API key" under the `pi_home` credential source, because the worker's empty attempt `$HOME` hid `~/.pi/agent/auth.json`.

### Known limitations

- Profile stages use a soft `allow_domains` check (agent-browser rejects its native allowlist with a profile or CDP). Profile-less stages get the native allowlist.
- The agent-browser key does not protect the Chrome profile folder and is not wired. A visible login window needs a screen; Docker Hosts fail the login stage with a clear message. Only macOS with agent-browser 0.38.2 was verified. The full list is in `docs/browser-internals.md`.

## [0.28.1] - 2026-09-30

### Fixed

- Project root resolution no longer requires git. `resolveStageflowContext` now finds the nearest `stageflow.yaml` first (like a `package.json` for npm), the same way for catalog discovery, trigger-adapter discovery, and stage/pipeline/trigger creation. `isGitProject` is still reported and still gates anything that genuinely needs git (checkout, worktrees), but no longer blocks reading or writing a catalog that has no git repo behind it. Previously, none of the three trigger adapters (schedule, GitHub poll, email) could discover triggers in a non-git catalog root at all.

## [0.28.0] - 2026-09-30

### Added

- Pipeline trigger and scheduler backbone: `kind: event` / `kind: schedule` trigger YAML, `TriggerSourcePort` adapter seam, and dynamic task mode (a firing event can build a one-off `TaskFile` instead of requiring a pre-authored task).
- Three trigger adapters, each a real `TriggerSourcePort` implementation: a GitHub poll connector (ETag-conditional, grouped by repo so N triggers on one repo cost one API call), a generic webhook adapter (per-trigger URL, HMAC-SHA256 verified), and an email connector (IMAP IDLE, connections pooled per mailbox, bounded-backoff reconnect).
- Generic `trigger_adapter_state` store table for adapter-persisted cursors (ETags, UID watermarks) shared across all three adapters.

### Fixed

- `event.config` was silently dropped on trigger creation (both HTTP and MCP); it now passes through opaquely to adapters.
- `STAGEFLOW_GITHUB_POLL_INTERVAL_MS` and `STAGEFLOW_TRIGGER_TICK_INTERVAL_MS` are now recognized Host env keys; setting either to tune an adapter's interval no longer crashes boot.
- The GitHub poll adapter no longer logs an error on every "nothing changed since last poll" tick — Octokit throws on HTTP 304, which was being caught and logged as a failure instead of handled as the expected no-op.

## [0.27.1] - 2026-09-26

### Fixed

- Registered catalog roots with a local `stageflow.yaml` now list pipelines/tasks without requiring git, so MCP/HTTP discovery matches `start_run` / validate for non-git projects.
- Cold Host seeded `examples` browse via `examples/stageflow.yaml` (symbolic `project_root: "examples"`).
- Empty catalog lists return a registration tip; absolute-path rejections keep the ban but include richer relative-path / CLI-ensure guidance.
- Unset `TMPDIR` / `TMP` / `TEMP` soft-defaults to `$STAGEFLOW_HOME/tmp` before the Host writability assert.
- HTTP health exposes `boot_providers` (and clarified live provider summary); MCP `get_health` includes `stageflow_home`.
- `sf init` / author defaults prefer a configured provider (or a loud placeholder) instead of silently assuming Anthropic.

### Changed

- **BREAKING:** Omitting `gate_kinds` no longer registers `ask_operator`. Only an explicit non-empty `gate_kinds` list registers the tool (kinds allowlist as before). `gate_kinds: []` remains explicit off. Stages that relied on omit-means-on must declare kinds. See `docs/hitl.md` and `docs/yaml-catalog.md`.
- Quickstart and setup skill split CLI smoke vs MCP smoke (Host + register + catalog-relative paths); docs contrast `STAGEFLOW_OPERATOR_CWD` (skills) vs catalog `project_root`.

## [0.27.0] - 2026-09-25

### Added

- Container image delivery (Slot 10): multi-stage `Dockerfile` (digest-pinned Node 22 slim, non-root `10001`, tini + `sf mcp`, `HEALTHCHECK` on `/livez`, toolchain at `/etc/stageflow/toolchain.json`); root `docker-compose.yml` for local try; `scripts/docker-smoke.sh` + CI job; GHCR multi-arch publish + cosign keyless sign-by-digest on the npm version gate. See `docs/docker.md`.
- `sf doctor` `store_integrity` check runs full `PRAGMA integrity_check` (boot/readyz stay on `quick_check`).
- `sf validate` flags absolute paths under `$STAGEFLOW_HOME` in stage prompts and verify commands (`catalog.stageflow_home_absolute_path`).

### Fixed

- `STAGEFLOW_BUILD_SHA` is an allowed Host env (image provenance / `/api/health` `build_sha`) so container boot no longer rejects the Dockerfile-baked value.
- Bound-run Pi `read`/`write`/`edit` allow the stage `checkoutRoot` (still deny other durable-root paths such as `state.db`, `agent/`, sibling worktrees).
- Bare repo cache uses `git clone --bare` with remotes-style fetch (`+refs/heads/*:refs/remotes/origin/*` and `+refs/tags/*:refs/tags/*`, no `remote.origin.mirror`); existing mirrored or `+refs/*:refs/*` caches are healed under the cache lock, short refs resolve via remotes tips, and non-`stageflow/` local heads are pruned so linked-worktree `git push` keeps working.
- For `GITHUB_TOKEN` / `GH_TOKEN`, `{ as: env }` is additive with askpass: curated env keeps the value and `GIT_ASKPASS` + token file are still materialised for plain HTTPS git.
- When a repository-bound run reaches `succeeded`, Stageflow reclaims the Host worktree (keeps `run_branch`; leaves `checkout_root` recorded; does not set `slimmed_at`). Fail/cancel and mid-pipeline checkouts are unchanged; retry after succeed soft-fails `checkout_reclaimed` when the path is gone.

### Changed

- `docs/mcp.md` Limitations / CLI-only table refreshed to match shipped Slot 9 surfaces (`skills`, `export_run`, debug-bundle).
- Stage-env migration / YAML catalog docs clarify that GitHub `{ as: env }` keeps askpass for HTTPS git.
- Docker Local try docs rewritten as a Compose first-run checklist; add root `.env.example` and align `docker-compose.yml` with `STAGEFLOW_PROVIDER_*` boot keys.
- Harness skills suite updated for Compose local try, drive-token MCP calls, `$STAGEFLOW_HOME` run store, repository/`ref` binding, and Slot 6 `secrets:` authoring.

## [0.26.0] - 2026-09-24

### Added

- Host-global project registry under `$STAGEFLOW_HOME`: durable `ensure` of absolute project roots; `sf run` ensure-then-starts before `start_run`; remotes may only use registered ∪ seeded catalog roots (no invent of unknown absolute `project_root`; Host boot cwd is not a catalog root). See `docs/mcp.md`, `docs/cli-reference.md`, `docs/data-directory.md`.
- Curated stage environment (Slot 6): stages no longer inherit Host ambient env; declare `secrets:`; file-backed git askpass; value redaction; proxy/CA passthrough; shared `$STAGEFLOW_HOME/cache`; MCP connect default 30s; finite stage-process/heap caps; Claude-as-root refusal. See `docs/migration-stage-environment.md`.

### Changed

- Catalog start/write path selection is shared (`resolveCatalogStartInput` / `resolveWritableCatalogRoot`); MCP `run_stage` and A2A string stage paths honor the same catalog containment as `start_run`.
- Operator-terminal run statuses (`cancelled` / `queued`) are preserved inside `deriveStatusFromStages` so recovery and projection cannot overwrite them.
- Host shutdown drains through a required `DrainableHost` adapter (single drain path).
- Stage worker builds / preserves curated env explicitly (forked workers keep launcher-granted secrets; in-process path filters via `buildStageEnvironment`).
- Path-checkout lease (`busy_checkout`) applies only to path-bound runs. Repository-bound runs each get their own worktree and may run in parallel on the same repository; attach/resume no longer re-lease worktree paths.
- `verify` commands run under `bash -c` (not `/bin/sh`).
- Stage MCP `${VAR}` interpolation resolves against the curated stage env only.

### Removed

- Dead `RunStore.listProjectRoots` (superseded by `listRegisteredProjects`) and unused `isMutatingApi` predicate (superseded by `requiredScopeFor`).

## [0.25.0] - 2026-09-21

### Added

- `run_stage`: run a single stage directly, without authoring a pipeline — a catalog stage path or a bare inline stage body, exactly one of `task_path`/`task`/`envelope_ref` for input, optional `blocking`/`timeout_ms` for a single-round-trip result instead of poll, and a per-call `model` override. Internally synthesizes a one-stage pipeline and runs it through the exact same path `start_run` uses, so it gets the same persistence, `verify`/retry, and HITL behavior and is pollable with `wait_run`/`get_envelope` like any other run. Exposed identically as an MCP tool, a new `sf run-stage` CLI command (distinct from the existing internal-only `sf internal run-stage`), and a new A2A operation. See `docs/mcp.md#run_stage`, `docs/cli-reference.md#sf-run-stage`, `docs/a2a.md`.
- `envelope_ref`: chain a `run_stage` call off a previously stored `StageEnvelope` — from another `run_stage` call or from any stage inside a full pipeline run — instead of an inline task. Accepts either one reference or an array of them; multiple references are resolved and namespaced under their `stageId` in the next call's `input` (disambiguated by `runId` on a `stageId` collision), with summaries combined into `goal`.
- A2A's `run_stage` operation deliberately bypasses `a2a.yaml`'s `publications`/`allowed_callers` allowlist — any authenticated caller can run any catalog or inline stage/pipeline through it, the same wildcard-access default the MCP tool and CLI give a local harness. A temporary trade-off for proving out standalone stage execution, not a hardened access-control surface; existing `invoke`/`answer` and their allowlist enforcement are unchanged.

## [0.24.0] - 2026-09-20

### Added

- Inbound A2A: publish explicit pipelines as A2A capabilities that other agents invoke over JSON-RPC. Discovery via Agent Card and per-publication contracts, durable at-most-once run submission, invoke/poll/results, caller-answerable clarification gates, result freezing with opaque artifact downloads, per-caller rate limits and admission caps, and terminal-task/message retention. See `docs/a2a.md`.
- `a2a.yaml` is auto-discovered at the project root (next to `stageflow.yaml`) when `sf ui` starts -- no environment variable required. `STAGEFLOW_A2A_CONFIG` still works as an explicit override for a config living outside the project. `sf a2a validate`/`sf a2a list` follow the same discovery rule, with `--config` now optional on both.
- New `sf a2a add-caller <id>` command: generates a caller's token and writes its `id`/`token_env` name into `a2a.yaml` (scaffolding the file if it doesn't exist yet), printing the token to export -- never writes a secret value to disk.

## [0.23.0] - 2026-09-15

### Added

- Live output streaming for a running stage: assistant text is now captured as it streams, batched every ~300ms, redacted for secret-shaped substrings, and persisted to a small size-capped `stream.log` per stage attempt. New poll-based MCP tool `tail_stage_log` (`{ runId, stageId, attempt?, since_offset? }` → `{ text, next_offset, attempt_complete, truncated?, earliest_offset? }`) lets any watcher (the console, a host integration) follow along with a byte-offset cursor. Always on, no pipeline flag; purely additive — `log.jsonl`, `list_stage_events`, and `resources/subscribe` are unchanged.

## [0.22.0] - 2026-09-15

### Added

- `start_run`'s `pipeline` field now also accepts an inline pipeline definition object (`{ id, stages: [...] }`), not just a filesystem path — validated and executed through the exact same path a file-based pipeline uses, so a host integration can delegate a well-defined, typed task without first writing and saving a YAML file. No new tool, no stage-count limit, no special-cased single-stage mode. A run started this way has no `pipeline_path` and can't be `rerun` — save it to a file if you want that.

### Fixed

- MCP `start_run` now returns a structured `{ error, validation }` body on a pipeline validation failure, matching `POST /api/runs`, instead of an uncaught bare-string error

## [0.21.0] - 2026-09-15

### Added

- `get_health`'s MCP response now includes a `version` field, so a host integration can detect a behavior change that doesn't add or remove a whole tool
- New lightweight `get_waiting_summary` MCP tool — a cheap count/identity list of waiting stages (no prompt bodies, artifacts, or questions) for status-bar badges, scoped by optional `runId` or `path`, spanning every project by default
- MCP inspect parity with the operator console: read-only `list_providers`, `list_models`, `list_project_mcp`, and `probe_project_mcp` (no login, settings-write, or Stage MCP attach)
- `describe_pipeline` includes Clone Chain, feedback-loop, and inbound route `if`/`on` wiring so agents can inspect before `start_run`
- `read_artifact` returns PNG/JPEG/GIF/WebP as MCP image content blocks (text stays JSON; unknown binary still errors)
- Lean `get_run` / `wait_run` (and the run resource) pass through `total_cost_usd` and clone `definition_id` when present on the store
- `decide_feedback_loop` appends a durable `feedback_loop_decided` stage event with optional `reason` before succeeded/failed
- Optional `attempt` on `get_envelope` to read a prior execution's stored envelope (omit = latest)
- `examples/mcp-hitl-tour` walkthrough for MCP-first HITL (`answer_gate`) and feedback-loop decide

### Fixed

- Feedback-loop `wait_for_human` source passes persist as `waiting`, then `succeeded`/`failed` on continue/abandon, so `get_run` no longer leaves the pass `running`

## [0.20.0] - 2026-09-15

### Added

- Stageflow now runs as a single global, auto-starting service instead of one process per project — `sf run`/`sf runs *` talk to it over HTTP, and it starts itself on first use, so opening a second project or git worktree no longer collides on port binding

### Changed

- Run data lives in one shared `~/.stageflow` store instead of per-project `.stageflow/` directories — a run started from any project shows up in `sf runs list` from any other project too
- `maxConcurrent` is a global setting for the whole service, not per-project
- `--operator-cwd`/`--operator-agent-dir` on `sf run` no longer have any effect, since the shared service's operator catalog is fixed once at its own startup; set `STAGEFLOW_OPERATOR_CWD`/`STAGEFLOW_OPERATOR_AGENT_DIR` before the service first starts instead

## [0.19.0] - 2026-09-14

### Added

- Resume a timed-out failed stage on the same attempt from the CLI, MCP, and operator console
- Collapsible feedback-loop banner on the run map; collapsed by default except when waiting for a human decision

### Fixed

- Feedback-loop remints keep Join and scheduling on the active clone cohort and skip superseded instances
- Stringified JSON objects in `emit_stage_envelope` and `ask_operator` arguments are coerced before schema validation
- Operator console hides superseded Clone Chain instances from the spatial map

## [0.18.0] - 2026-09-12

### Added

- Clone Chains: a sealed emitter → clone child → Join path. N is the length of one named-`$ref` Clone Array; `clone_cap` and `clone_mode` sit on the emitter's pipeline entry; each Clone Instance receives that array element only
- Deterministic `if` on forward Route entries, and `type: loop` Route entries as current loop authoring

### Changed

- Pipeline wiring is `route` / `entry` only. Listed Route targets always run (no agent `fork_choice` pick list)

### Removed

- `clonable`, envelope `clone_forks`, and skip / once / fanout as current cloning
- `needs`, `fork`, and `feedback_loop` as current pipeline-stage fields

## [0.17.0] - 2026-09-10

### Added

- GitHub-Actions-style log panel on the run detail page, alongside the existing conversational transcript: every tool call, message, and lifecycle event renders as a collapsible step with a status indicator, human-readable label (e.g. `Read app.ts`, `Bash npm test`), duration, and a one-line preview of its result
- The step responsible for a stage failure auto-expands, with a pinned banner linking straight to it
- Either side of the transcript/logs split can be hidden independently; logs are shown by default
- `npm run dev:watch` — a live-reload local dev loop for the backend (paired with the existing `npm run ui:dev` for the frontend), so UI/backend changes no longer require a manual build + restart cycle

## [0.16.0] - 2026-09-10

### Added

- Per-stage and per-run LLM cost/token tracking, sourced from the Claude Agent SDK's and pi-ai's own per-turn accounting — no separate pricing table
- `stage_executions.cost_usd` / `usage_json`, summed across attempts into `StageSnapshot.cost_usd` and across stages into `RunSummary.total_cost_usd`
- `sf run` prints a `Cost:` line in human output and `total_cost_usd` in `--json`
- Cost badges in the UI on the runs list, run detail header, and each stage

### Fixed

- `claudeAdapter`: the interrupt-on-tool-result path could break out of the turn before the SDK's cost-bearing `result` message arrived, silently losing usage data on every successful Claude-backed stage

## [0.15.0] - 2026-09-10

### Added

- Target catalog dialect: `io`, `verify`, and `on_verify_fail` on pipelines and stages
- Dual-read of legacy `payload_schema`, `pre_emit_checks`, `completion`, and `recovery` onto the same IR
- `sf migrate-yaml` to rewrite a catalog onto the target spelling
- Optional task `input` checked against entry `io.input`
- Pipeline-root `schemas:` for `$ref`, with sequential `io` subset checks at load
- `sf run --json` optional `findings` (including `pipeline.model_applies` and `task.entry_input_unmet`)

### Changed

- Public docs and author skills teach `io` / `verify` / `on_verify_fail`; first-party examples convert to the target dialect

## [0.14.0] - 2026-09-09

### Added

- Optional `model` defaults on `stageflow.yaml` and `*.pipeline.yaml`; stages may omit `model` when a higher tier fills it
- Resolution at pipeline load: `stage.model ?? pipeline.model ?? stageflow.yaml model`, failing with `stage.missing_model` when unset (no silent hardcoded model)
- `LoadedStageConfig` / `materializeStageModels` so loaded stages carry a required effective model
- Operator console New Stage: inherit default model; blank custom “Other” is rejected
- Fixtures under `tests/fixtures/model-hierarchy/` and docs for model defaults vs `agent` backend selection

### Changed

- Invalid present `stageflow.yaml` fails pipeline load with catalog/manifest errors instead of being skipped as “no global model”
- Create stage/pipeline APIs reject empty/whitespace `model` instead of coercing to inherit

## [0.13.0] - 2026-09-09

### Added

- Stage `mcp:` allowlists from project `.mcp.json`, resolved and interpolated before the agent session opens
- Isolated Pi/Claude MCP attach so a stage only receives the servers it names; host MCP files stay out of the session
- Operator console Settings: list project MCP servers and Check connect without opening a stage
- `STAGEFLOW_STAGE_ARTIFACTS_DIR` stamped into MCP args and stage `system_prompt` so MCP tools can write into the attempt artifacts directory
- Image run artifacts (PNG/JPEG/GIF/WebP) served with the matching content type and rendered in the Files pane
- Walkthroughs: `examples/stage-mcp/`, `examples/playwright-mcp/`, and `examples/context7-mcp/`

### Fixed

- Settings Check uses eager MCP lifecycle so a cached Pi MCP metadata file is not treated as a live connect

## [0.12.1] - 2026-09-08

### Changed

- Harness `stageflow-author` documents run-derived anti-patterns as Always-do contracts (emit, artifacts, checkout writers, review remediation, completion wiring)
- `stage-prompt-template` and `catalog-mapping` harden prompts and DAG shape for those contracts; `stageflow-session-capture` catalog authoring matches the same emit/artifact/summary rules

## [0.12.0] - 2026-09-07

### Added

- `payload_schema` / `clone_input_schema` string constraints: `pattern` (JS RegExp, unicode), `minLength`, and `maxLength`
- `nullable: true` on nested schema nodes (compiles to a union with `null`; root object cannot be nullable)

### Changed

- Keywords `pattern`, `minLength`, `maxLength`, and `nullable` that were previously ignored are now enforced at compile/runtime

## [0.11.0] - 2026-09-07

### Added

- Generic multi-parent fan-in: a stage may `needs` two or more catalog parents; the join receives `priorEnvelopesByStage` keyed in YAML declaration order
- Structured `needs` items `{ id, on }` so a join can accept `succeeded`, `failed`, or `skipped` per parent without failing the run
- `examples/generic-fan-in/` walkthrough for the diamond join and the accepted-failure variant

## [0.10.0] - 2026-09-07

### Added

- Claude Agent SDK backend as an alternative to Pi for stage execution, selected via `agent: claude` in `stageflow.yml` at global, pipeline, or gated stage scope
- HITL parity for the Claude backend: non-blocking `ask_operator` handling with session-marker-based resume, matching Pi's wait/answer lifecycle
- Parameterized `StagePort` contract tests covering both backends

## [0.9.0] - 2026-09-02

### Added

- `sf --version` / `sf -V` print the package version without opening a catalog or run store
- `sf runs` host-down operator verbs: `list`, `show`, `waiting`, `wait`, `answer`, `retry`, `abandon`, `rerun`

### Changed

- Harness `stageflow-run` answers HITL on a down host with `sf runs waiting` / `answer` / `wait` instead of starting a disposable `sf mcp --mcp-stateless` bridge
- Harness `stageflow-run` presents mappable HITL gates on the host native question UI when one exists, and still submits through `answer_gate`. A representable `multi_question` is one picker call, not sequential cards.
- Public docs catch up to the 0.8 console (spatial map, gated workspace, stage deep links), full-catalog task validation, MCP via `sf mcp`, and YAML wiring vs body / clone-join contracts

### Fixed

- GitHub Release notes include every CHANGELOG version since the last published GitHub Release, not only the latest package.json bump
- Manual **Repair GitHub Release notes** workflow rewrites published GitHub Release notes from CHANGELOG when a version gap was missed

## [0.8.0] - 2026-09-01

### Added

- Spatial map-first run detail page: zoomable stage graph, gated workspace (logs / files / envelopes / HITL), and stage deep links (`#/runs/:id/stages/:stageId`)

### Changed

- Runs and Pipelines list rows stack identity above a full-width mini track so catalog paths stay readable
- Created runs show `not started` (still gray status) and a `Start run` primary action until history exists

### Fixed

- Run-page polish: workspace header wrap, single envelope/artifact chrome, camera refit when the workspace opens, readable node Retry/Abandon icons, focus rings, clone-aware aside labels, and quieter failure/turn transcript dividers

## [0.7.0] - 2026-09-01

### Changed

- **BREAKING:** Parallel clone join requires every clone to succeed. A clone failure skips the join and its descendants; sibling clones still run. Sequential fail-fast is unchanged.

### Fixed

- Cursor provider resolution prefers `pi-cursor-sdk` `dist/index.js` (0.3+) over `src/index.ts`, so parallel Cursor stages load the isolated per-session store.

## [0.6.0] - 2026-08-31

### Added

- Rich MCP operator surface: `validate`, `describe_pipeline`, `list_waiting`, `retry_stage`, `abandon_stage`, `rerun`, plus catalog/control parity with the console
- `wait_run` long-poll for agent observation (`until=any|waiting|terminal`) with progress notifications
- Session-backed MCP by default, `stageflow://runs/{runId}` resources, and `sf mcp` standalone host
- Shared `createHttpHost` for `sf ui` and `sf mcp` (`/mcp`, `requestTimeout=0`, Origin checks)

### Changed

- **BREAKING (MCP):** sessions are the default transport mode (`--mcp-stateless` / `STAGEFLOW_MCP_STATELESS=1` for opt-out)
- **BREAKING (MCP):** `list_pipelines` / `list_tasks` return `{path,id}` objects instead of path strings (greenfield; no prior MCP clients)

## [0.5.0] - 2026-08-28

### Added

- Clonable successors: pipeline `clonable` / `clone_cap` and envelope `clone_forks` (`skip` | `once` | `fanout`) so a completing stage can clone one successor N times, then join
- Parallel clone join receives every clone envelope (including failures); sequential clones fail-fast
- Fan-out instance ids (`{catalogId}~{n}`) in the run store, CLI `--stage`, console, and MCP
- Operator console clone tracks and HITL on a selected clone instance
- `examples/clonable-fanout/` walkthrough (skip / once / parallel / sequential / mix)

## [0.4.0] - 2026-08-27

### Added

- CI headless run access: `sf run --json --include stages`, `sf envelope get` (`envelope` / `handoff` formats), `sf export-run`, `sf artifact read`
- `sf skills list` / `sf skills install` (`--from-path`, `--from-zip`) for provisioning Pi skills in CI
- Pipeline stage entry `skill:` binding (resolved at stage start; missing skill fails the stage)
- `.github/actions/sf-run` composite for run + optional handoff extraction + export
- `examples/archify-on-pr/` — PR diagram automation dogfood (conditional fork, Archify skill, GHA deliver)
- `scripts/prepare-ci-context.sh` and `scripts/deliver-diagrams.sh` for deterministic CI context and Archify deliver
- Fork-skipped stages persist as `skipped` in the run store and appear correctly in CLI/MCP projections

### Fixed

- Architecture deliver no longer pins evidence to the ephemeral `pull_request` merge commit (`GITHUB_SHA`); uses PR head SHA via `ci-context.json`

## [0.3.0] - 2026-08-26

### Added

- Conditional stage routing: pipeline `fork` field (`select: one | subset`, optional `allow_none`) and envelope `fork_choice`; unchosen branches and descendants are `skipped`
- Repo-root `stageflow.yaml` manifest and `sf init` scaffold
- Git-root `.stageflow` run store; global auth under `~/.stageflow` by default

### Changed

- **BREAKING:** Pipeline-owned catalog replaces legacy `pipelines/` + `stages/` + cwd layout. Stages are object entries with `uses:` or inline bodies; filenames use `*.pipeline.yaml` / `*.task.yaml`.
- **BREAKING:** `--pipeline` requires a filesystem path (no bare pipeline id).
- **BREAKING:** MCP `start_run` requires a pipeline path.
- **BREAKING:** MCP `list_pipelines` and `list_tasks` return manifest filesystem paths, not bare ids.
- Migrated repo fixtures, examples, docs, and CI workflows to pipeline-owned paths.

See `docs/yaml-catalog.md` and `docs/quickstart.md` for the pipeline-owned authoring model.

## [0.2.0] - 2026-08-25

### Added

- Headless CI guest contract: `sf run --json` with exit codes `0` / `1` / `2`
- `--skip-gates` flag to fail HITL stages instead of parking
- Optional CI identity stamped on run creation
- Unified guest module for run start and completion reporting
- GitHub Release pipeline dogfooding via Stageflow stages

### Changed

- HITL park reports `waiting` outcome (exit `2`) instead of success
- Busy start remapped to exit `1`

### Fixed

- `sf` bin resolves main correctly when installed as a symlink

## [0.1.0] - 2026-08-24

### Added

- Initial public release: YAML catalog (pipelines, stages, tasks)
- Pi-native stage worker with fresh session per stage
- Typed envelope handoffs and stage artifacts
- Operator console (`sf ui`) with HITL gate replies
- MCP Streamable HTTP endpoint at `/mcp`
- SQLite run store under `.stageflow/`
- `sf validate`, `sf providers`, parallel pipeline DAG support

[Unreleased]: https://github.com/tejasghutukade/stageflow/compare/v0.19.0...HEAD
[0.19.0]: https://github.com/tejasghutukade/stageflow/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/tejasghutukade/stageflow/compare/v0.17.0...v0.18.0
[0.15.0]: https://github.com/tejasghutukade/stageflow/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/tejasghutukade/stageflow/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/tejasghutukade/stageflow/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/tejasghutukade/stageflow/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/tejasghutukade/stageflow/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/tejasghutukade/stageflow/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/tejasghutukade/stageflow/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/tejasghutukade/stageflow/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/tejasghutukade/stageflow/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/tejasghutukade/stageflow/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/tejasghutukade/stageflow/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/tejasghutukade/stageflow/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/tejasghutukade/stageflow/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/tejasghutukade/stageflow/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/tejasghutukade/stageflow/compare/a30b7b4...v0.2.0
[0.1.0]: https://github.com/tejasghutukade/stageflow/commit/a30b7b4
