# <img src="ui/public/stageflow-icon.svg" alt="" width="44" height="44" valign="middle"> Stageflow

Open-source runtime for **configurable multi-stage agent workflows** with typed handoffs, DAG execution, human gates, MCP, CI, and a local operator console.

[![Website](https://img.shields.io/badge/website-stage--flow.dev-111111)](https://stage-flow.dev)
[![npm version](https://img.shields.io/npm/v/stageflow)](https://www.npmjs.com/package/stageflow)
[![npm downloads](https://img.shields.io/npm/dm/stageflow)](https://www.npmjs.com/package/stageflow)
![Node >=20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![GitHub issues](https://img.shields.io/github/issues/tejasghutukade/stageflow)](https://github.com/tejasghutukade/stageflow/issues)
[![CI](https://img.shields.io/github/actions/workflow/status/tejasghutukade/stageflow/ci.yml?branch=main)](https://github.com/tejasghutukade/stageflow/actions/workflows/ci.yml)

<p align="center">
  <a href="https://github.com/tejasghutukade/stageflow/releases/download/media/stageflow-demo.mp4"><img src="https://github.com/tejasghutukade/stageflow/releases/download/media/stageflow-demo.gif" alt="Stageflow demo: a pipeline runs, pauses at a human gate, resumes, and finishes in the operator console" width="800"></a>
</p>

<p align="center">
  <a href="https://github.com/tejasghutukade/stageflow/releases/download/media/stageflow-demo.mp4">Watch the 76s demo (MP4)</a> ·
  <a href="https://github.com/tejasghutukade/stageflow/releases/download/media/stageflow-demo-long.mp4">Full walkthrough (3 min)</a>
</p>

Author pipeline-owned YAML in your project. Stageflow schedules each stage in a fresh agent session, moves context through explicit envelopes and artifacts, and persists run state under `~/.stageflow/`. [Pi](https://github.com/badlogic/pi-mono) is the current agent execution backend. Bins: **`sf`** and **`stageflow`**.

## Why Stageflow?

Multi-step agent work breaks down when every handoff is ad hoc — a shell script here, a chat transcript there, no shared contract between steps. You end up re-explaining context, losing artifacts, and unable to run the same flow locally and in CI.

Stageflow treats **stages as the unit of composition**. You author pipeline-owned YAML — `*.pipeline.yaml`, `*.task.yaml`, optional `stageflow.yaml` manifest — and define whatever workflow fits your domain: release automation, research pipelines, content review, SDLC, ops runbooks, or something entirely custom. Each stage runs in a **fresh Pi session**, emits a typed **envelope** for the next stage, and can pause on **human-in-the-loop (HITL)** gates when you need an operator in the loop.

The same pipeline runs three ways without rewriting anything:

- **Locally** — `sf ui` for triage, provider setup, and gate replies
- **Headless / CI** — `sf validate` and `sf run --json` with predictable exit codes
- **Via MCP** — Streamable HTTP tools when `sf ui` or `sf mcp` is running

**Stageflow is not an SDLC tool.** Software delivery is a popular pattern in fixtures and dogfood flows, but stages are user-authored and domain-agnostic. If you can express a multi-step workflow in YAML, Stageflow can run it on Pi.

## Features

- **Pipeline-owned YAML** — `*.pipeline.yaml` with inline stages or `uses:` refs; separate `*.task.yaml` files; optional repo-root `stageflow.yaml` manifest
- **Path-based CLI** — `--pipeline` and `--task` take filesystem paths (no bare-id lookup)
- **Pi-native** — runs on `@earendil-works/pi-coding-agent`; store credentials in `~/.stageflow/agent/auth.json` (`sf_owned`)
- **Envelope handoffs** — typed stage payloads and artifacts via `write_stage_artifact` / `emit_stage_envelope`
- **Verified stage execution** — after-phase `verify` checks with durable evidence, plus `on_verify_fail` repair or manual operator recovery ([guide](docs/verified-stage-execution.md))
- **HITL gates** — operator questions in the console; CI exits `2` when a run is waiting
- **Agents** — project-owned, revisioned agents (`agents/*.agent.yaml`) with granted tools, ask-first approvals, traces, channels, schedules and a public web chat page ([guide](docs/agents.md))
- **Functions** — sandboxed JavaScript a stage or agent can call: verification checks, routing choices and tools, each limited to the files, environment variables and network origins it declares. Revisioned, testable in the console, and pinned per run ([guide](docs/functions.md))
- **Evals** — check a stage or an agent against a dataset: graders, repeats, honest statistics, compare two runs, and sort failures into what to fix ([guide](docs/evals.md))
- **Operator console** — an Inbox for gates and agent approvals, pipeline runs, agents and their sessions, connections, MCP servers and settings at `http://127.0.0.1:3847` ([guide](docs/operator-console.md))
- **MCP endpoint** — Streamable HTTP at `/mcp` when `sf ui` or `sf mcp` is running. A control token is off unless you set one or turn generation on (`require_control_token` or `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1`). The Docker quick start leaves it off. When it is on, clients send `Authorization: Bearer <token>` (token in `~/.stageflow/control-token`, see [MCP access control](docs/mcp.md#access-control))
- **MCP servers for agents and stages** — add servers, secrets and OAuth sign-in from Settings → Project MCP, or in the project `.mcp.json` ([guide](docs/mcp-servers.md))
- **Connections** — Slack, Telegram, iMessage and AgentMail channels, WhatsApp (experimental) and email accounts, managed from one page ([guide](docs/channels.md))
- **Standalone stage execution** — run a single stage directly with `start_run` with `stage` (MCP tool, `sf run-stage` CLI, or the A2A `start_run` with `stage` operation), no pipeline file required; chain calls with `envelope_ref` (one or many prior results) instead of a pipeline DAG
- **CI / headless** — `sf validate --strict --json`, `sf run --json` with exit codes `0` / `1` / `2`
- **Parallel stages** — pipeline DAG with fan-out, join, and Clone Chains (one Clone Instance per Clone Array element; see [YAML catalog](docs/yaml-catalog.md#clone-chain))
- **Definition-time graph view** — `sf graph --pipeline <path>` prints how a pipeline is wired before any run (terminal diagram or `--json`)
- **SQLite run store** — global `~/.stageflow/` state (`state.db` plus per-run workspaces), shared across every project since Stageflow became a single auto-starting service

**Experimental.** These work today, but their shape may still change between releases: A2A, WhatsApp, email rules, browser attach, container browser hosts and live view, the Claude and Cursor backends, and automatic failure sorting in evals (Jev). The console marks A2A with **Exp**. Pipelines, stages, HITL gates, agents with their web chat and channels, connections, the CLI, MCP, the run store and evals themselves are the stable core. On a self-hosted Host, a customer agent on iMessage, Telegram or AgentMail with `channel.access: authenticated` and identity on answers only that customer's orders and account ([who should talk to a channel agent](docs/agents.md#who-should-talk-to-a-channel-agent), [consumer identity](docs/consumer-identity.md)).

## Architecture at a glance

![Stageflow architecture: pipeline definitions and operator interfaces drive the orchestration runtime, which coordinates agent execution and persisted state](docs/img/stageflow-architecture.svg)

The scheduler owns orchestration semantics: DAG readiness, bounded parallelism, fan-out/join, conditional routing, retries, skipped branches, and resumable human gates. Agent execution sits behind `StagePort`; Pi supplies the current coding-agent session, while Stageflow owns pipeline state, stage workspaces, handoff validation, and the interfaces used by the CLI, console, MCP, and CI.

See [Architecture](docs/architecture.md) for component boundaries, execution flow, persistence, recovery behavior, and the tradeoffs behind fresh sessions and explicit handoffs.

## Get started

### Docker (recommended)

Run Stageflow from the published image. It is [`ghcr.io/tejasghutukade/stageflow`](https://github.com/tejasghutukade/stageflow/pkgs/container/stageflow). `0.73` is the current minor tag (`0.73.35` is that exact release).
```bash
docker run --rm --name stageflow \
  -e STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1 \
  -p 127.0.0.1:3847:3847 \
  -v stageflow-data:/data \
  ghcr.io/tejasghutukade/stageflow:0.73 \  sf ui
```

Open [http://127.0.0.1:3847](http://127.0.0.1:3847). Connect a provider under **Settings → Providers**, then **New pipeline** on the Pipelines page. The `stageflow-data` volume keeps that state across runs.

The published port stays on `127.0.0.1`. The process inside the container binds `0.0.0.0`, which is what Docker port publish needs, so `STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1` lets it start with no control token. That is safe only while the port is published on `127.0.0.1`; never use `-p 3847:3847`. To require a token, use `-e STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` instead ([Docker — Turn on the control token](docs/docker.md#turn-on-the-control-token)). `sf ui` is required because the image command is `sf mcp`.

To show the console a project directory:

```bash
docker run --rm --name stageflow \
  -e STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1 \
  -e STAGEFLOW_ENSURE_PROJECT_ROOTS=/project \
  -p 127.0.0.1:3847:3847 \
  -v stageflow-data:/data \
  -v "$PWD":/project \
  ghcr.io/tejasghutukade/stageflow:0.73 \  sf ui
```

Building from this checkout, instead of pulling, is [Docker — Local try](docs/docker.md#local-try-compose).

### Node

Install the `sf` command on the machine when you want it in the shell. Requires **Node.js ≥ 20**.

**Quick install (macOS / Linux):**

```bash
curl -fsSL https://raw.githubusercontent.com/tejasghutukade/stageflow/main/install.sh | bash
```

**npm:**

```bash
npm i -g stageflow
# or
npx stageflow
# or, from a packed tarball
npm i -g ./stageflow-*.tgz
```

`better-sqlite3` ships prebuilds for common platforms. `--ignore-scripts` is fine when a prebuild exists. Benign `node-gyp` warnings during install can be ignored if `require("better-sqlite3")` works.

In a project directory (preferably a git repo):

```bash
sf init
sf ui
sf run --pipeline pipelines/hello.pipeline.yaml --task tasks/hello.task.yaml
```

`sf init` scaffolds `stageflow.yaml`, `pipelines/hello.pipeline.yaml`, and `tasks/hello.task.yaml`. Connect a provider before `sf run` — see below. The console is [http://127.0.0.1:3847](http://127.0.0.1:3847).

**Harness skills** (Cursor, Claude Code, Codex, Pi, OpenCode) — from a consumer project:

```bash
npx skills add tejasghutukade/stageflow
```

Then ask the agent to set up Stageflow. Details: [docs/skills-suite.md](docs/skills-suite.md).

**Workshop** (**New pipeline** on the Pipelines page, or `#/workshop`; it has no rail item) drafts a pipeline in chat and saves it under `workshop/<pipeline-id>/` so it shows up on Run. Guide: [docs/workshop.md](docs/workshop.md).

Expanded walkthrough: [docs/quickstart.md](docs/quickstart.md)

## Connect a model provider

Each stage sets a **`model`** id in YAML (e.g. `anthropic/claude-sonnet-5-5`). The matching provider must be authenticated before runs succeed — `sf validate` does not check auth.

**Operator console** (easiest for local setup):

```bash
sf ui
```

Open **Settings → Providers** (or **Connect** from the rail when nothing is configured) and sign in with API key or OAuth.

**CLI** (works headless and in CI):

```bash
sf providers list
sf providers login anthropic --type api_key
sf providers login anthropic --type api_key --api-key-env ANTHROPIC_API_KEY
```

Use `sf providers list` to see provider ids and supported auth types (`api_key`, `oauth`).

**Credential storage:** credentials live in Stageflow's global store (`sf_owned`), at `~/.stageflow/agent/auth.json`:

```bash
sf providers detect
sf providers source set sf_owned
```

Pi is Stageflow's current agent execution backend. Stageflow owns the workflow layer around it, and you do not need Pi CLI `/login` as a prerequisite when providers are configured through the console or `sf providers`.

Full reference: [docs/providers.md](docs/providers.md)

## Operator console

Start the console with `sf ui` (default `http://127.0.0.1:3847`).

- **Inbox** — pipeline gates and agent approvals that wait on you, then failed and finished runs; Approve or Deny without leaving the page, with optional desktop notifications
- **Pipeline runs** — active and recent runs, capacity, and status at a glance
- **Run detail** — Timeline, Graph or List of the stages; select a stage for its transcript, events, envelope and artifacts. Created runs show **not started** with a **Start run** action until history exists
- **Pipelines, Tasks, Catalog, Triggers** — browse and edit the YAML, start runs; **New pipeline** drafts one in the Workshop
- **Agents** and **Agent sessions** — a directory with each agent's reach (web chat link, channel, schedule), cost and status; create and edit with version history; sessions, approvals and a run inspector
- **Functions** — a directory of functions; create and edit with an Access section that follows the code, a test panel and run history; attach to a stage or agent with one **Allow** ([guide](docs/console-functions.md))
- **Connections** — channels, email accounts and tool servers
- **Settings** — Providers (`sf_owned` credential storage), Concurrency, MCP server, Project MCP (servers, secrets, sign-in) and Notifications
- **Command palette** — `⌘K` from any page. Page-by-page guide: [docs/operator-console.md](docs/operator-console.md)

Brand assets live under `docs/img/` (`stageflow-og.svg`, `stageflow-icon.svg`).

## Headless / CI

The guest actor is the CLI (`sf` / `stageflow`). `sf ui` and MCP are not required in the job.

```bash
sf validate --strict --json
```

Validate exits `0` or `1` only (no waiting / `2`). With no flags, `sf validate` checks pipelines and tasks in the manifest (plus stages). `--pipeline` validates that pipeline and its stages only; `--task` validates that task file. It never proves provider auth or checkout paths.

```bash
sf providers login <providerId> --api-key-env <VAR>
```

If the provider also supports OAuth, pass `--type api_key`.

```bash
sf run --pipeline pipelines/hello.pipeline.yaml --task tasks/hello.task.yaml --json
```

The process exits `0` when the Run succeeded, `1` when it failed (including a busy start), and `2` when waiting. `sf run --json` prints one stdout document. `ok` is true only for `succeeded`. Busy has no `runId`.

| outcome | ok | runId | exit |
|---|---|---|---|
| `succeeded` | true | present | `0` |
| `failed` | false | present after start; omit when start never created a run | `1` |
| `waiting` | false | present | `2` |
| `busy` | false | omit | `1` |

On a mixed Pipeline, default wait parks the Run (exit `2`). `--skip-gates` fails the Stage (exit `1`). A Pipeline with no HITL does not need the flag.

Post-run extraction (dogfooded in [Archify PR diagrams](examples/archify-on-pr/)):

```bash
sf run ... --json --include stages > sf-run.json
sf envelope get --from sf-run.json --stage author-diagrams --format handoff --json
sf skills install --from-zip <url> --skill-name archify
```

See [docs/ci.md](docs/ci.md) for the full CI recipe and [`.github/actions/sf-run`](.github/actions/sf-run) composite action.

## State

Runtime state (SQLite `state.db` and per-run workspaces) is **global** — `~/.stageflow/` (`$STAGEFLOW_HOME`) — shared across every project on the machine. `sf_owned` auth lives at `~/.stageflow/agent/auth.json`. Per-project settings (`maxConcurrent`, `credentialSource`) still live at `<git-root>/.stageflow/settings.json`. If `.stageflow` is missing and `.software-factory` exists from an older install, the next store open renames it to `.stageflow` once.

## Privacy and telemetry

Stageflow sends nothing to its maintainers unless you opt in. If you do, the Host sends anonymous usage counts (versions, run outcomes, which features are used), never your prompts, code, YAML, paths, names or secrets. Turn it off or keep it off with **No thanks** in the console prompt, Settings -> Privacy & telemetry, `sf telemetry off`, or `DO_NOT_TRACK=1` (which locks it off). Details and the full event list: [docs/telemetry.md](docs/telemetry.md).

Separately, the Host may **look up new releases** (npm registry, optional `ghcr.io` for Docker, GitHub for release notes) using a fixed User-Agent and no identifying data — not product telemetry. Turn that off in Settings -> Updates, with `STAGEFLOW_UPDATE_CHECK=0`, or it stays off in CI, managed consoles, and source checkouts. [docs/updates.md](docs/updates.md#network-and-privacy).

## MCP

Host MCP via `sf ui` or `sf mcp` at `http://127.0.0.1:3847/mcp` (URL printed on boot). A bare `/mcp` URL loads the 18 core tools; add `?toolsets=all` (or named sets) for the full 63 — see [Toolsets](docs/mcp.md#toolsets). Sessions are the default. Point a Cursor (or other) MCP client at that URL. Do not run both hosts against the same store.

Stageflow runs as **one global auto-starting service per machine** (not one process per project): `sf run`, `sf run-stage`, and `sf runs *` health-probe the well-known port and spawn the service headlessly if nothing answers, so you do not have to start `sf ui`/`sf mcp` by hand before using the CLI.

HITL-aware tools include `wait_run`, `answer_gate`, `list_waiting`, and `decide_feedback_loop`. Inspect tools (`list_catalog` with `kind: providers`, `list_catalog` with `kind: models`, `read_pipeline` with `view: dag`, …) are read-only. `start_run` with `stage` runs a single stage directly, no pipeline file required — see [Standalone stages](#standalone-stages) below. Full tool list: [docs/mcp.md](docs/mcp.md).

Stages use project `.mcp.json` plus stage `mcp` names. See [YAML catalog — Stage MCP](docs/yaml-catalog.md#stage-mcp).

## Standalone stages

Run a single stage directly, without authoring a pipeline: the MCP `start_run` with `stage` tool, the `sf run-stage` CLI command, and (over A2A, only when that caller has `allow_run_stage` — see below) the `start_run` with `stage` operation all give a calling agent (Claude Code, Cursor, Codex, Pi, ...) the same capability, so it can decide what to run next itself rather than following a pre-authored DAG. Chain calls with `envelope_ref` — a reference to a previous call's stored envelope, one or many at once — instead of copying results around by hand. Full reference: [docs/mcp.md#tools](docs/mcp.md#tools), [docs/cli-reference.md#sf-run-stage](docs/cli-reference.md#sf-run-stage).

## A2A (experimental)

MCP is for your own trusted, local tools. A2A's `invoke` operation is a second, gated door for other agents on the network: publish specific pipelines in a separate `a2a.yaml`, and outside callers invoke them over JSON-RPC with a bearer token, poll for results, and download frozen artifacts -- never touching your internal run IDs or unpublished pipelines. A2A `start_run` with `stage` (above) stays off until that caller has `allow_run_stage: true`. A caller without it can invoke only the pipelines published to them.

Drop `a2a.yaml` next to `stageflow.yaml` and it's auto-discovered when `sf ui` starts -- no extra flag needed. `sf a2a add-caller <id>` registers a caller and generates its token. Full reference: [docs/a2a.md](docs/a2a.md).

## Stageflow vs Conductor

Both projects address multi-step agent workflows. They differ in orchestration model and runtime.

| | **Stageflow** | **Conductor** |
|---|---------------|---------------|
| **Model** | Configurable **stages** on Pi; pipeline-owned YAML (any domain) | Multi-**agent** workflow graph |
| **Orchestration** | Pipeline DAG + stage worker | Jinja routing, no LLM in router |
| **Unit of work** | Task → Pipeline → Stage attempts | Workflow → Agents |
| **Handoff** | Typed **envelope** + artifacts | Agent output → context |
| **Human gates** | Console + MCP + harness native question UI | Dashboard + TUI fleet |
| **Runtime** | Node.js, Pi coding agent | Python, Copilot/Claude SDKs |
| **Best for** | Personal/team **multi-stage Pi workflows** you define (releases, research, SDLC, …) | Enterprise multi-agent workflows |

If you want deterministic YAML routing across many agents, look at [Conductor](https://github.com/microsoft/conductor). If you want stage-bound Pi runs with reviewable envelopes and an operator console for **workflows you author**, use Stageflow.

## Examples

| Example | Description |
|---------|-------------|
| **[archify-on-pr](examples/archify-on-pr/)** | **Featured** — PR diagram automation: conditional fork, skill binding, envelope handoff, GHA deliver |
| [hello-world](examples/hello-world/) | Single stage, domain-neutral |
| [plan-review](examples/plan-review/) | Multi-stage with operator gate — SDLC-style **example** |
| [conditional-fork](examples/conditional-fork/) | Exclusive fork routing with operator branch choice |
| [stage-mcp](examples/stage-mcp/) | Stage MCP via project `.mcp.json` and a local echo fixture |
| [playwright-mcp](examples/playwright-mcp/) | One stage: open a page and save a PNG screenshot (Playwright MCP) |
| [context7-mcp](examples/context7-mcp/) | Three stages: resolve a library, fetch docs, write a brief (Context7 MCP) |
| [github-release](examples/github-release/) | Dogfood: draft + publish GitHub Release |
| [mcp-hitl-tour](examples/mcp-hitl-tour/) | MCP-first HITL: gates, fan-out/join, `wait_for_human` decide |
| [ci-validate](examples/ci-validate/) | Strict validate in CI |

Index: [examples/README.md](examples/README.md)

## Documentation

Full docs: **[tejasghutukade.github.io/stageflow](https://tejasghutukade.github.io/stageflow/)** (GitHub Pages). Source in [`docs/`](docs/).

| Doc | Description |
|-----|-------------|
| [docs/README.md](docs/README.md) | Documentation index |
| [docs/architecture.md](docs/architecture.md) | Runtime components, execution flow, persistence, and design decisions |
| [docs/hosted.md](docs/hosted.md) | Embed Stageflow from another application and receive ordered run events |
| [docs/embedding-a-host.md](docs/embedding-a-host.md) | Start a Host in your own program on your own stores (`stageflow/host`) |
| [docs/quickstart.md](docs/quickstart.md) | Expanded quick start |
| [docs/yaml-catalog.md](docs/yaml-catalog.md) | Pipelines, stages, tasks schema |
| [docs/cli-reference.md](docs/cli-reference.md) | `sf init`, `sf run`, `sf run-stage`, `sf graph`, `sf validate`, `sf ui`, `sf mcp`, `sf envelope`, `sf export-run`, `sf artifact`, `sf skills`, `sf providers`, `sf eval` |
| [docs/envelopes.md](docs/envelopes.md) | Handoff envelope contract |
| [docs/verified-stage-execution.md](docs/verified-stage-execution.md) | After-phase `verify`, evidence, and `on_verify_fail` repair / manual recovery |
| [docs/hitl.md](docs/hitl.md) | Gate kinds, `--skip-gates`, exit code `2` |
| [docs/ci.md](docs/ci.md) | `--json`, env vars, GitHub Actions |
| [docs/mcp.md](docs/mcp.md) | MCP tool reference, including standalone `start_run` with `stage` |
| [docs/a2a.md](docs/a2a.md) | Publish pipelines for other agents to call over JSON-RPC (A2A), plus `start_run` with `stage` when that caller has `allow_run_stage` (off by default) |
| [docs/providers.md](docs/providers.md) | Pi providers, `sf providers` |
| [docs/docker.md](docs/docker.md) | Docker Compose local try, image pull/run, backup, self-hosting |
| [docs/operator-console.md](docs/operator-console.md) | Console navigation, command palette, shortcuts and routes; one page per area ([Inbox](docs/console-inbox.md), [Runs](docs/console-runs.md), [Agents](docs/console-agents.md), [Connections](docs/console-connections.md), [Settings](docs/console-settings.md)) |
| [docs/functions.md](docs/functions.md) | Functions: the three kinds, writing the code, access and grants, attaching, revisions, testing, limits, troubleshooting. Also [first function](docs/guides-functions-first-function.md), [console](docs/console-functions.md) and [API](docs/function-api.md) |
| [docs/evals.md](docs/evals.md) | Evals for stages and agents: datasets, graders, runs, compare, failure sorting, the engine |
| [docs/agents.md](docs/agents.md) | Agents: definition, runtime, approvals, channels, schedules, web chat |
| [docs/mcp-servers.md](docs/mcp-servers.md) | Add MCP servers, secrets and OAuth; use them from agents and stages |
| [docs/channels.md](docs/channels.md) | Connections and communication channels |
| [docs/telemetry.md](docs/telemetry.md) | Opt-in product telemetry: what is sent and never sent, how to turn it off, the relay |
| [docs/environment-variables.md](docs/environment-variables.md) | Every `STAGEFLOW_*` environment variable |
| [docs/workshop.md](docs/workshop.md) | Workshop Author — chat-draft a pipeline, save it, and run it |
| [docs/skills-suite.md](docs/skills-suite.md) | Harness skills — router + jobs for Cursor, Claude Code, Codex, Pi, OpenCode |

## Develop from source

```bash
git clone https://github.com/tejasghutukade/stageflow.git
cd stageflow
npm i
npm run build && npm run ui:build   # ui:build builds the UI and copies assets into dist/ui
sf ui
```

Run tests: `npm test` and `npm run ui:test`. Typecheck: `npm run typecheck`. The package install check is `npm run test:pack` (CI runs it on its own).

## License

MIT © Tejas G

**Support:** [GitHub Issues](https://github.com/tejasghutukade/stageflow/issues) · [SUPPORT.md](SUPPORT.md)

**Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md)
