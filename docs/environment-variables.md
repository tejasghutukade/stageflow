# Environment variables

Every variable the Host and CLI read, in one place. Details live in the page each row links to.

**Boot check.** At start the Host refuses any `STAGEFLOW_*` variable it does not know (`config_unknown_key`), so a typo cannot silently do nothing. `STAGEFLOW_ALLOW_UNKNOWN_CONFIG=1` turns that into a warning. The known list is `KNOWN_STAGEFLOW_ENV_KEYS` in `src/config/hostConfig.ts`, plus the prefixes `STAGEFLOW_PROVIDER_`, `STAGEFLOW_SLIM_`, `STAGEFLOW_PURGE_` and `STAGEFLOW_CONTROL_TOKEN_`. Precedence for settings that also exist in `config.yaml`: CLI flag, then environment, then file, then default.

**Empty values.** An empty variable is treated as set for numeric agent settings: `STAGEFLOW_AGENT_SESSION_IDLE_MINUTES=""` and `STAGEFLOW_AGENT_STALL_SECONDS=""` both parse as `0`, which switches the idle release and the stall watchdog **off**. Leave them unset to get the defaults; do not pass them through Compose as `${VAR:-}`.

## Host and network

| Variable | Purpose |
|----------|---------|
| `STAGEFLOW_HOME` | Host state directory (default `~/.stageflow`; `/data` in Docker). See [Data directory](data-directory.md) |
| `STAGEFLOW_CREDENTIAL_HOME` | Where provider auth and `channel-secrets.json` live (default `~/.stageflow`) |
| `STAGEFLOW_CONNECTIONS_FILE` | Overrides the `connections.yaml` location. See [Channels](channels.md#connectionsyaml) |
| `STAGEFLOW_BIND` | Listen address for `sf ui` / `sf mcp` |
| `STAGEFLOW_SANDBOX_PORT` | Pinned port for the live-HTML shell. An integer from 1024 to 65535. Loopback consoles bind that port on loopback; in Docker or on a non-loopback console bind it listens on `0.0.0.0` inside the process so a published `127.0.0.1` mapping can reach it. If that port is taken, the shell stays off. Unset on loopback: the Host tries the next 20 ports after the console port; unset in Docker or on a non-loopback bind leaves the shell off. See [Live HTML artifacts: the sandbox origin](artifacts.md#live-html-sandbox) |
| `STAGEFLOW_CONSOLE_PORTS` | Comma-separated loopback ports a browser opens the console on when they differ from the Host's listen port (a container's published port). Both loopback names of each are added to the live-HTML shell's `frame-ancestors` and allowed parents; public links do not change. An invalid entry makes the Host ignore the value and log `sandbox.console_ports_invalid`. See [Live HTML artifacts: the sandbox origin](artifacts.md#live-html-sandbox) |
| `STAGEFLOW_SANDBOX_PUBLIC_ORIGIN` | The `https` origin (no path, query or userinfo) where visitors reach the sandbox listener through your proxy, for HTML cards and live HTML on a public deployment. Its host must differ from `STAGEFLOW_PUBLIC_URL` and `STAGEFLOW_PUBLIC_CHAT_URL`; otherwise it is ignored and the Host logs `sandbox.public_origin_ignored`. See [Live HTML artifacts: the sandbox origin](artifacts.md#live-html-sandbox). |
| `STAGEFLOW_SANDBOX_DISABLED` | `1` does not start the live-HTML shell. The console then uses the scriptless preview |
| `STAGEFLOW_ARTIFACT_ALLOW_EVAL_LIBS` | `1` allows a live HTML manifest to select a vendored library whose `needsEval` flag is set, and only when that entry also sets `allowEval: true`. Unset or any other value rejects the publish. The sandbox shell also refuses `'unsafe-eval'` unless this is set when the shell is served. See [Live HTML artifacts: libraries](artifacts.md#live-html-libraries) |
| `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND` | `1` starts a non-loopback bind with no control token. The shipped compose file sets it, with the port published on `127.0.0.1` only. Leave unset when that port is reachable beyond this machine. `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` in the environment wins over it |
| `STAGEFLOW_ALLOWED_HOSTS` | Extra Host/Origin names accepted (loopback always allowed; `*` rejected). Needed for any public hostname, including webhook and web chat URLs. A Host bound (`STAGEFLOW_BIND`) to one non-loopback IP also accepts that IP on its own port, so its own calls, such as the eval engine's callback, are not refused |
| `STAGEFLOW_REQUIRE_CONTROL_TOKEN` | `1` or `true` turns on control-token generation. `0` or `false` leaves it off. Unset follows `require_control_token` in `$STAGEFLOW_HOME/config.yaml`, which defaults to off. Env wins over the file |
| `STAGEFLOW_CONTROL_TOKEN`, `_FILE` | Drive-scoped bearer token (32+ chars). Setting one turns bearer auth on. Generation stays off until `STAGEFLOW_REQUIRE_CONTROL_TOKEN` or `require_control_token: true` is set; then an unset token reuses `$STAGEFLOW_HOME/control-token` (mode 0600, owned by this user, not a symlink) or mints one and writes it after listen. `Control token:` is printed when this process mints a token. Later starts print the file path only. The CLI reads that file only when generation is on; a stage worker does not |
| `STAGEFLOW_CONTROL_TOKEN_<NAME>`, `_FILE` | Named drive token |
| `STAGEFLOW_READ_TOKEN`, `_FILE` | Read-scoped bearer token |
| `STAGEFLOW_SERVICE_PORT` | Port of the shared global service (tests only) |
| `STAGEFLOW_NO_AUTOSTART` | Do not start the Host from CLI verbs (containers) |
| `STAGEFLOW_NO_STARTERS` | `1`: never copy the [starter pipelines](quickstart.md#starter-pipelines) into a new workspace |
| `STAGEFLOW_AUTOSTART_TIMEOUT_MS` | How long the CLI waits for an autostarted Host (default 10000) |
| `STAGEFLOW_NO_OPEN` | Do not open a browser for `sf ui` |
| `STAGEFLOW_REQUEST_TIMEOUT_MS` | HTTP request receive timeout (default 60000) |
| `STAGEFLOW_MAX_CONNECTIONS` | `server.maxConnections` (default 256) |
| `STAGEFLOW_SHUTDOWN_GRACE_MS` | SIGTERM drain budget (default 8000) |
| `STAGEFLOW_MCP_STATELESS` | Disable MCP sessions (tests/debug) |
| `STAGEFLOW_ALLOW_UNKNOWN_CONFIG` | Warn instead of failing on unknown `STAGEFLOW_*` variables or config keys |
| `STAGEFLOW_BUILD_SHA` | Commit surfaced on health and `--version --json` |
| `STAGEFLOW_IMAGE_DIGEST` | Image digest recorded in run manifests |
| `STAGEFLOW_IN_DOCKER` | `1` marks a container for browser human-login hints |
| `STAGEFLOW_INSTALL_METHOD` | Overrides automatic install detection for updates (`npm-global`, `docker`, `source`, `npx`, `project-local`, `pnpm-global`, `yarn-global`, `bun-global`, `version-manager-shim`, `managed`, `unknown`). Invalid values are ignored; the Docker image sets `docker`. See [Updates](updates.md#install-detection-and-override) |
| `STAGEFLOW_UPDATE_CHECK` | `0` turns off background and manual update checks for this Host. See [Updates — turning checks off](updates.md#turning-checks-off) |
| `STAGEFLOW_UPDATE_DRAIN_MS` | How long an apply waits for active stages to finish before cancelling (default 30 minutes). The update drain does not signal stage workers |
| `STAGEFLOW_UPDATE_PROGRESS_FILE` | Set by the detached updater on the relaunched Host. The Host writes migration timestamps there so the health check can wait. Operators leave this unset |
| `STAGEFLOW_NPM_REGISTRY` | npm registry base URL used for release lookups (before `npm_config_registry` / `NPM_CONFIG_REGISTRY`, then the public registry). See [Updates — network](updates.md#network-and-privacy) |
| `STAGEFLOW_LOG_FORMAT`, `STAGEFLOW_LOG_LEVEL`, `STAGEFLOW_LOG_MAX_LINE_BYTES` | Host logging. See [CLI reference](cli-reference.md#environment-variables-selected) |

The detached updater resolves `npm-cli.js` next to `process.execPath` (the Node install's `lib/node_modules/npm/bin/npm-cli.js`, not `npm` on `PATH`). Tests set `SF_UPDATE_NODE_PATH` to a Node binary path; resolution uses that path instead, and the value is never written to disk. `SF_UPDATE_INSTALL_TIMEOUT_MS` (default 10 minutes), `SF_UPDATE_HEALTH_BASE_MS` (default 120 seconds), `SF_UPDATE_HEALTH_CAP_MS` (default 30 minutes), `SF_UPDATE_LOCK_WAIT_MS`, and `SF_UPDATE_POLL_MS` override those deadlines. They are not `STAGEFLOW_*` keys.

## Runs, stages and storage

| Variable | Purpose |
|----------|---------|
| `STAGEFLOW_MAX_CONCURRENT_RUNS`, `_PER_PROJECT`, `STAGEFLOW_MAX_QUEUED` | Admission. See [CI](ci.md#concurrency-env-vars) |
| `STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN`, `STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES` | Stage concurrency caps |
| `STAGEFLOW_STAGE_EXECUTION` | `inprocess` (default): Pi stages run their model loop in the Host with the curated stage environment and Host-held model credentials. There is **no crash or memory isolation**: a crash or a memory-hungry session takes the Host with it. `process`: each stage runs in a worker child process; deprecated, kept for one release, and the Host logs one deprecation line when it is set. Claude and `cursor/...` stages use a worker in either mode. To switch back, set `STAGEFLOW_STAGE_EXECUTION=process` and restart the Host. See [Stage environment](migration-stage-environment.md) |
| `STAGEFLOW_MCP_CALL_LIMIT` | MCP calls one Pi stage attempt or one agent turn may make (default 100; a positive integer, anything else means the default). See [Tool permissions](mcp-servers.md#tool-permissions) |
| `STAGEFLOW_STAGE_STALL_SECONDS` | Silence from a Pi stage model before the attempt fails (default 180, `0` disables). Independent of `timeout_ms` and of `STAGEFLOW_AGENT_STALL_SECONDS`. Must be a non-negative integer; empty, negative, or non-integer values stop Host boot with `config_invalid`. A stall is parked and resumable like a timeout. Time spent in a running tool, `ask_operator`, compaction, or Pi auto-retry backoff is not counted. The Claude backend does not use this watchdog. See [YAML catalog](yaml-catalog.md) |
| `STAGEFLOW_STAGE_HEARTBEAT_SECONDS` | How often the Host logs a `stage.heartbeat` line for a running stage (default 60, `0` disables, at most 86400). Must be a whole number of seconds; anything else stops Host boot with `config_invalid`. See [Stage heartbeat](agent-runtime.md#stage-heartbeat) |
| `STAGEFLOW_STAGE_CONTAINER_IMAGE` | Image for the per-attempt sandbox. When set, `read`, `write`, `edit`, `bash`, `command` verify checks and the stage's function tools run in that container; the image needs `bash`, and `node` for function tools. Unset keeps those tools on the host |
| `STAGEFLOW_STAGE_CONTAINER_DOCKER_BIN` | Docker client used to start that sandbox (default `docker`) |
| `STAGEFLOW_STAGE_READONLY_DIR` | One absolute host directory. When set, every stage sandbox bind-mounts it read-only at that same path. The directory must exist and be at least three levels deep. If it is missing, the stage fails before the agent starts. Unset mounts nothing from the host |
| `STAGEFLOW_STAGE_ENV_ALLOW`, `STAGEFLOW_STAGE_ENV_PASSTHROUGH` | Extend the curated stage environment. See [Stage environment](migration-stage-environment.md) |
| `STAGEFLOW_SECRET_REGISTRY` | Comma list of Host env names stages may declare under `secrets:` |
| `STAGEFLOW_REQUIRE_PROVIDERS` | Providers that must be configured at boot |
| `STAGEFLOW_DISABLED_CAPABILITIES` | Comma list of capabilities this Host does not offer: `provider_setup`, `agent_backend:claude`, `model_provider:cursor`, `browser_sessions`, `inbound_email`, `local_tool_servers`, `host_settings`, `host_maintenance`, `usage_data`, `skill_install`, `channel_connections`, `evals`, `consumer_identity`, `a2a`, `public_inbound`, `github_polling`. An unknown id stops the Host at start (`config_invalid`). Unset keeps everything on. See [Host capabilities](host-capabilities.md) |
| `STAGEFLOW_WEB_CHAT_GENERATED_SLUGS` | `1`: the Host mints every public web chat link itself. A `web_chat.slug` an author or an agent file chooses that is not the agent's current link is refused (`web_chat.slug_not_generated`); `slug: ""` still rotates it. Same as `createHost({ webChat: { generatedSlugsOnly: true } })`. See [Embedding a Host](embedding-a-host.md#agents-of-several-owners) |
| `STAGEFLOW_PROVIDER_<NAME>_…` | Provider credentials. See [Providers](providers.md) |
| `STAGEFLOW_OPENROUTER_MAX_TOKENS` | OpenRouter session output cap (default 32768). A positive integer raises or lowers it; `0` leaves Pi's catalog limit. Invalid values stop the Host at boot. See [Providers: OpenRouter output limit](providers.md#openrouter-output-limit) |
| `STAGEFLOW_AUTO_RESUME_INTERRUPTED`, `STAGEFLOW_MAX_AUTO_RESUMES` | Boot auto-resume of interrupted stages (off by default; cap 3) |
| `STAGEFLOW_RETRY_ROOT_WAIT_TIMEOUT_MS` | How long an in-process retry that waits for the root run to settle will block. MCP and REST retry return once the attempt is scheduled. |
| `STAGEFLOW_RUN_BRANCH_TEMPLATE` | Branch name template for repository-bound runs |
| `STAGEFLOW_GIT_AUTHOR_NAME`, `_EMAIL`, `STAGEFLOW_GIT_COMMITTER_NAME`, `_EMAIL` | Identity for commits made in run workspaces |
| `STAGEFLOW_ENSURE_PROJECT_ROOTS` | Comma list of project roots to register at boot |
| `STAGEFLOW_TOOLCHAIN_MANIFEST` | Path to the toolchain manifest used by preflight |
| `STAGEFLOW_LEGACY_YAML` | `0` rejects legacy authoring keys |
| `STAGEFLOW_ENGINE_SHADOW` | `1` follows each new run with the next engine without acting, and writes `engine-shadow.json` in the run workspace. Off by default. See [Engine events](engine-events.md#shadow-mode) |
| `SF_ENGINE` | `next` starts new runs on the next engine (opt-in preview). Unset uses the current engine, which stays the default. A pipeline the next engine cannot run still starts on the current engine. The choice is stored on the run and does not change later. See [Engine events](engine-events.md#opting-in) |
| `STAGEFLOW_ACTIVITY_TEXT_LIMIT`, `STAGEFLOW_ACTIVITY_VERBOSE` | Transcript truncation and verbosity |
| `STAGEFLOW_EVALS_KEEP_WORKDIR` | `1` keeps the eval engine's work directory (`$STAGEFLOW_HOME/eval-runs/<evalRunId>/`: generated config, results, logs) after a run, for debugging. Otherwise it is removed when the run ends. See [Evals](evals.md#troubleshooting) |
| `STAGEFLOW_SHOW_INTERNAL_AGENTS` | `1` shows the console's built-in agents (Workshop author, agent author, Guide) read-only on the Agents page and in the eval agent picker, for maintainers. Unset, they stay hidden. See [Agents](agents.md#internal-agents) |
| `TYPESAFE_API_KEY`, `JEV_API_KEY` | TypeSafe key for [sorting failed eval results](evals.md#sort-failures), read after the stored `typesafe` provider credential and `STAGEFLOW_PROVIDER_TYPESAFE_API_KEY`. Not `STAGEFLOW_` variables, so the boot check ignores them |
| `STAGEFLOW_EVALS_SMOKE` | Test only, not read by the Host: `1` enables the opt-in real-engine test `tests/evals.promptfoo.smoke.test.ts` (needs the engine installed and network access). See [Evals](evals.md#the-engine) |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` | Judge key for rubric graders when the credential file has no `api_key` entry for that provider. See [Evals: Judge models](evals.md#judge-models) |
| `STAGEFLOW_GC_INTERVAL_MS` | Garbage-collection interval (default 1 h, `0` disables) |
| `STAGEFLOW_BARE_CACHE_TTL_MS`, `STAGEFLOW_SLIM_ARTIFACT_MAX_BYTES`, `STAGEFLOW_SLIM_*`, `STAGEFLOW_PURGE_*` | Retention knobs |
| `STAGEFLOW_ARTIFACT_VERSIONS_KEEP` | How many published versions to keep (default 10, integer 1–1000), plus any pinned version. See [Artifacts](artifacts.md#publishing) |
| `STAGEFLOW_FUNCTION_HISTORY_DAYS` | How many days of function invocation rows to keep (default 30, integer 1–3650). The retention sweep also drops rows beyond `STAGEFLOW_FUNCTION_HISTORY_MAX_ROWS`. See [Functions](function-api.md#revisions-and-invocations) |
| `STAGEFLOW_FUNCTION_HISTORY_MAX_ROWS` | How many newest function invocation rows to keep (default 50000, integer 1–1000000). Each sweep deletes at most 5000 rows. See [Functions](function-api.md#revisions-and-invocations) |
| `STAGEFLOW_DISK_WARN_BYTES`, `STAGEFLOW_MIN_FREE_DISK_BYTES` | Free-disk warning and admission floor (bytes or `N%`) |
| `STAGEFLOW_SQLITE_BUSY_TIMEOUT_MS`, `STAGEFLOW_SQLITE_SYNCHRONOUS`, `STAGEFLOW_SQLITE_WAL_AUTOCHECKPOINT` | SQLite pragmas |
| `STAGEFLOW_ALLOW_NETWORK_STORE` | Escape hatch to boot on NFS/CIFS (unsupported) |
| `STAGEFLOW_TRIGGER_TICK_INTERVAL_MS` | Schedule-trigger tick (default 30000, `0` disables) |
| `STAGEFLOW_GITHUB_POLL_INTERVAL_MS` | GitHub-trigger poll (default 60000, `0` disables) |
| `STAGEFLOW_A2A_CONFIG` | Path to `a2a.yaml`; wins over the project file and `$STAGEFLOW_HOME/a2a.yaml`. See [A2A](a2a.md) |
| `STAGEFLOW_PUBLIC_URL` | The address people reach this Host at. Default A2A `public_url` when `a2a.yaml` has none (an explicit `public_url` wins). The console also shows it in Settings → MCP server instead of the browser's address, and `GET /api/host-info` reports it. HTTPS origin; HTTP on loopback. An invalid value is ignored by the console and rejected by A2A. See [A2A](a2a.md) |
| `STAGEFLOW_MCP_RETURN_ADDRESS` | The public address MCP sign-ins return to. Unset: this computer's loopback address. See [Return address and client id](mcp-servers.md#return-address-and-client-id) |
| `STAGEFLOW_MCP_CLIENT_METADATA_URL` | A client id metadata document to present to MCP servers that take one |
| `STAGEFLOW_PUBLIC_CHAT_URL` | Origin that serves public web chat when it is not the console's origin (for example a separate hostname). The agent's shareable link, identity sign-in redirect and channel step-up links start from it. Falls back to `STAGEFLOW_PUBLIC_URL`, then to the address the console was opened from. Same validation as `STAGEFLOW_PUBLIC_URL` (https, or http on loopback only). With no usable origin, step-up records `step_up_origin_missing`, issues no token, and the turn fails with `identity.step_up_required`. Add its hostname to `STAGEFLOW_ALLOWED_HOSTS`. See [Web chat](guides-agents-web-chat.md#behind-a-reverse-proxy) |
| `STAGEFLOW_PLATFORM_URL` | Address of the hosting platform that gives this Host remote browsers. When set (with the token), `browser.host` defaults to `platform`. See [Platform host](browser.md#platform-host) |
| `STAGEFLOW_PLATFORM_TOKEN` | This Host's token for that platform. Never passed to a stage, even by `STAGEFLOW_STAGE_ENV_PASSTHROUGH` |
| `STAGEFLOW_OPERATOR_CWD`, `STAGEFLOW_OPERATOR_AGENT_DIR` | Operator checkout and Pi agent dir (CI) |
| `STAGEFLOW_CURSOR_EXTENSION` | Path to the Cursor Pi extension |
| `STAGEFLOW_AGENT_AUTH_PATH` | Provider auth file stamped into stage workspaces (`PI_HOME_AUTH_PATH` is the deprecated name) |

## Agents

| Variable | Default | Purpose |
|----------|---------|---------|
| `STAGEFLOW_AGENT_SESSION_IDLE_MINUTES` | 30 | Minutes of inactivity before a session's Pi session and MCP processes are released; `0` keeps them. Empty parses as `0` |
| `STAGEFLOW_AGENT_STALL_SECONDS` | 180 | Silence from the model before a turn fails; `0` turns the watchdog off. Empty parses as `0`. Stage stalls use `STAGEFLOW_STAGE_STALL_SECONDS` instead |
| `STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS` | 30000 | Agent schedule tick; `0` disables. See [Schedule an agent](guides-agents-schedule.md) |
| `STAGEFLOW_AGENT_CHANNEL_LISTENERS` | on | `0` stops the Host holding AgentMail and iMessage streams |
| `STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS` | off | `1` lets agents use `cursor/*` models, whose own file and shell tools bypass grants and approvals |
| `STAGEFLOW_PUBLIC_CHAT_ORIGINS` | none | Comma list of extra browser origins allowed to call the public chat API. See [Web chat](guides-agents-web-chat.md) |
| `STAGEFLOW_WORKSPACE_ID` | `local` | Workspace id the [consumer identity](consumer-identity.md#turn-identity-on-from-the-console) database is bound to. Sign-in tokens must carry the same value. A database made for another id is refused |
| `STAGEFLOW_IDENTITY_ALLOW_LOOPBACK` | off | `1` lets the identity order API and OIDC fixtures use plain http on `localhost`, `127.0.0.1` and `::1`. For local testing only |
| `STAGEFLOW_MCP_ENV_ALLOW` | none | Comma list of Host env names agents and **Check** may use to fill `${NAME}` in MCP servers. Provider and cloud credential names and the control tokens are never allowed |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | Collector base URL; spans go to `<endpoint>/v1/traces` when an agent sets `observability.otlp: true` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | none | Full traces URL; wins over the base endpoint |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | `key=value,key=value` headers sent to the collector |
| `PI_MCP_ADAPTER_OAUTH_FILE_KEY` | generated | Key for the encrypted MCP OAuth store (`agent/mcp-oauth-encrypted`). Keep the key and store together; losing either signs servers out |
| `PI_CODING_AGENT_DIR` | `$STAGEFLOW_HOME/agent` | Pi agent directory (set per stage attempt by the runtime) |
| `PI_CURSOR_SETTING_SOURCES` | none | Cursor setting sources for the Cursor provider |

## Set by the Host, not by you

Stages receive `STAGEFLOW_CHECKOUT`, `STAGEFLOW_RUN_WORKSPACE`, `STAGEFLOW_REPOSITORY`, `STAGEFLOW_REF`, `STAGEFLOW_BASE_SHA`, `STAGEFLOW_RUN_BRANCH` and `STAGEFLOW_STAGE_ARTIFACTS_DIR`. Do not set these on the Host.

## Product telemetry {#product-telemetry}

Anonymous usage telemetry is off unless you opt in. See [Product telemetry](telemetry.md) for consent, locks, events, and delivery.

| Variable | Default | Purpose |
|----------|---------|---------|
| `STAGEFLOW_TELEMETRY` | unset | `1` or `true` forces telemetry on (headless). `0` or `false` locks it off. Unset: consent file and locks decide. Read from the env snapshot captured before startup, not from `process.env` after boot |
| `STAGEFLOW_TELEMETRY_ENDPOINT` | `https://telemetry.stage-flow.dev/batch` (Stageflow relay) | Send telemetry to your own relay or a PostHog batch URL instead |
| `STAGEFLOW_TELEMETRY_KEY` | unset | PostHog project API key included in each batch only together with `STAGEFLOW_TELEMETRY_ENDPOINT`. A key alone is not sent to the Stageflow relay |

Lock rules also honor `DO_NOT_TRACK` and `CI` from the same startup snapshot (not listed here because they are not `STAGEFLOW_*` keys).

## OpenUI telemetry

Stageflow sets `OPENUI_TELEMETRY_DISABLED=1` and deletes `OPENUI_RUNTIME_TELEMETRY_ENABLED` just before it loads `@openuidev/lang-core`, whichever entry loads it: the CLI, the Host, or the `stageflow`, `stageflow/kernel` and `stageflow/conformance` imports. A program that imports the package does not need to set them first. The CLI and the Host also set `DO_NOT_TRACK=1`; `stageflow/kernel` and `stageflow/conformance` leave it as it is. There is no Stageflow setting that turns this telemetry on. The package's install script is not on the `allowScripts` allowlist, so `npm install` does not run it.

## Docker

The shipped `docker-compose.yml` passes a fixed set of variables. Add others under `environment:` in your own override. See [Docker](docker.md).
