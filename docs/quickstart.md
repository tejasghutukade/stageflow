---
layout: default
title: Quickstart
---

# Quick start

Docker is the recommended way to run Stageflow: pull the published image and open the console. Install Node when you want the `sf` command on the machine. Either way you author the stages yourself: Stageflow does not ship built-in stage types.

## Docker (recommended)

The image is [`ghcr.io/tejasghutukade/stageflow`](https://github.com/tejasghutukade/stageflow/pkgs/container/stageflow). `0.73` is the current minor tag (`0.73.8` is that exact release). Each release is also tagged `x.y.z` and `x.y`.
```bash
docker run --rm --name stageflow \
  -e STAGEFLOW_REQUIRE_CONTROL_TOKEN=1 \
  -p 127.0.0.1:3847:3847 \
  -v stageflow-data:/data \
  ghcr.io/tejasghutukade/stageflow:0.73 \  sf ui
```

Open [http://127.0.0.1:3847](http://127.0.0.1:3847). Go to **Settings → Providers** and connect a model, then **New pipeline** on the Pipelines page. Pipelines you save in the console live on the `stageflow-data` volume, under `/data`.

The published port stays on `127.0.0.1`. The process inside the container still binds `0.0.0.0`, which is what Docker port publish needs. Control tokens are off unless you set one or turn generation on. `STAGEFLOW_REQUIRE_CONTROL_TOKEN=1` does that, which this command needs because the process binds `0.0.0.0`. The container logs print `Control token: <token>` on first start. Later starts reuse it and print the file path. Copy that line into the console when it asks. If the logs don't show it (for example after a restart, when the token is reused), run `docker exec <container> cat /data/control-token`. Do not publish the port on `0.0.0.0`. Pass `sf ui` because the image command is `sf mcp`.

To browse a project that is already on the machine, mount it and register that path:

```bash
docker run --rm --name stageflow \
  -e STAGEFLOW_REQUIRE_CONTROL_TOKEN=1 \
  -e STAGEFLOW_ENSURE_PROJECT_ROOTS=/project \
  -p 127.0.0.1:3847:3847 \
  -v stageflow-data:/data \
  -v "$PWD":/project \
  ghcr.io/tejasghutukade/stageflow:0.73 \  sf ui
```

That project needs the same files as the Node scaffold below (`stageflow.yaml`, a pipeline, a task), or you create them from the console. Building the image from a git checkout, instead of pulling it, is [Docker — Local try](docker.md#local-try-compose).

## Node

Use this when you want `sf` in the shell on the machine.

- **Node.js ≥ 20**
- A Pi-compatible model provider (connect before your first run)

Try without a global install (avoids `npm i -g` permission issues on many Linux setups):

```bash
npx stageflow@latest --version
```

Persistent install:

```bash
npm i -g stageflow
# If EACCES: npm config set prefix ~/.local && export PATH="$HOME/.local/bin:$PATH"
# or: curl -fsSL https://raw.githubusercontent.com/tejasghutukade/stageflow/main/install.sh | bash
```

### Golden path (Node)

```bash
mkdir my-stageflow && cd my-stageflow && git init
npx stageflow@latest providers login openrouter --type api_key --api-key-env OPENROUTER_API_KEY
npx stageflow@latest init
npx stageflow@latest validate --strict
npx stageflow@latest ready --pipeline pipelines/hello.pipeline.yaml
npx stageflow@latest ui    # http://127.0.0.1:3847
npx stageflow@latest run --pipeline pipelines/hello.pipeline.yaml --task tasks/hello.task.yaml
```

Connect a provider **before** `sf init` when you can — `sf init` fills `model` from the single configured provider. If you already ran `sf init` with `CHANGE_ME`, run `sf providers login …` then `sf init --fix-model`. `sf validate` warns on `CHANGE_ME`. `sf run` refuses to start while a model is still `CHANGE_ME`. `sf ready` also reports when the model’s provider is not connected.

## 1. Scaffold the catalog

In an empty project directory (preferably a git repo), run:

```bash
sf init
```

(Or `sf init --fix-model` after connecting a provider.)

This creates:

| File | Purpose |
|------|---------|
| `stageflow.yaml` | Manifest — declares which directories to browse and validate |
| `pipelines/hello.pipeline.yaml` | Single inline stage pipeline |
| `tasks/hello.task.yaml` | Task file |

**Manual alternative** — same shape without `sf init`:

**`stageflow.yaml`**

```yaml
version: 1
catalog:
  pipelines:
    - pipelines
    - workshop
  tasks:
    - tasks
    - workshop
  patterns:
    pipeline: "*.pipeline.yaml"
    task: "*.task.yaml"
```

`workshop` is the scan root for pipelines saved from [Workshop Author](workshop.md). The directory is created on the first save.

**`pipelines/hello.pipeline.yaml`**

```yaml
id: hello
stages:
  - id: hello
    model: "CHANGE_ME/<provider-model>"
    system_prompt: Say hello and emit a success envelope.
    io:
      input:
        schema:
          type: object
      output:
        schema:
          type: object
```

`sf init` fills `model` from the single configured provider when one is logged in (for example `openrouter/auto` or `anthropic/claude-sonnet-4-5`). With none or more than one configured provider, it writes the loud placeholder `CHANGE_ME/<provider-model>` — replace it before running.

**`tasks/hello.task.yaml`**

```yaml
id: hello
goal: Run the hello pipeline scaffold.
```

Stages are **object entries** with inline bodies or `uses:` paths — not bare string ids. Author contracts with `io` / `verify` / `on_verify_fail` — see [YAML catalog](yaml-catalog.md).

## 2. Validate the catalog

```bash
sf validate --strict
```

With no flags, `sf validate` checks all pipelines and tasks declared in `stageflow.yaml` (manifest-all), plus the stages those pipelines reference. `--strict` promotes manifest warnings (missing manifest, empty catalog) to errors. `CHANGE_ME` model placeholders surface as validation warnings.

It does not prove provider auth or checkout paths — use `sf ready --pipeline <path>` for that.

## 3. Connect a provider

Either open the operator console:

```bash
sf ui
```

Go to **Settings → Providers** and connect a model, or use the CLI:

```bash
sf providers list
sf providers login anthropic --type api_key --api-key-env ANTHROPIC_API_KEY
```

See [Providers](providers.md) for `sf_owned` credential storage.

### Starter pipelines

On a new install, Stageflow adds four starter pipelines to your workspace (`$STAGEFLOW_HOME/workspace/starters/`) when a provider is connected — from `sf providers login`, `sf starters install`, or the first `sf ui` / host boot. Each one is filled in with your default model, so it runs as is. List them with `sf starters list`.

| Starter | What it shows |
|---------|---------------|
| `topic-brief` | One stage: task input, structured output, a saved file |
| `draft-with-approval` | A stage that waits for your approval before the run goes on |
| `parallel-research` | Three stages running at the same time, then one that waits for all of them |
| `triage-and-route` | Routing a run down one path based on a stage's output |

Pick one under **Start a run** in the console. The starters are ordinary files: edit them, copy them, or delete the `starters` folder (or one starter's folder) when you no longer need them. Stageflow adds them only once, so a deleted starter does not come back, and an existing workspace never gets them.

## 4. Run the pipeline

```bash
sf run --pipeline pipelines/hello.pipeline.yaml --task tasks/hello.task.yaml
```

`--pipeline` and `--task` require **filesystem paths** — there is no bare-id fallback.

`sf run` is an HTTP client of a single **global** Stageflow service shared by every project on the machine — it auto-starts that service (headless, no browser) the first time anything needs it, and reuses it if `sf ui`/`sf mcp` is already running. Each stage runs in a **fresh Pi session**. When the stage agent finishes, it must call `emit_stage_envelope` once (see [Envelopes](envelopes.md)). On success the pipeline completes and run state is stored under the **global durable root** (`$STAGEFLOW_HOME`, default `~/.stageflow/`) — one shared store for every project, not a per-project `.stageflow/` folder. See [Data directory](data-directory.md). Pipeline/task catalog resolution (`stageflow.yaml`, `pipelines/`, `tasks/`) still stays project-local, resolved from whichever git root you're running in.

## 5. Operate via the console

With `sf ui` running (default `http://127.0.0.1:3847`):

Start `sf ui` before running any pipeline if you want the console open: `sf run` (or any mutating `sf runs` command) auto-starts the same global service headlessly the first time it's needed, and a second process can't then bind the console to that already-occupied port. Running `sf ui` first — as in step 3 above — avoids this; it becomes the one running instance everything else talks to.

- **Runs** — see active and recent runs
- **Run detail** — spatial stage map; select a stage for transcripts, envelopes, and HITL
- **Start a run** — rail button or `#/new` with pipeline and task pre-filled
- **Workshop** — `#/workshop` drafts a pipeline in chat and saves it into `workshop/<pipeline-id>/`. See [Workshop Author](workshop.md).

If a stage calls `ask_operator`, the run pauses until you reply in the console. See [Human-in-the-loop](hitl.md).

## CLI smoke vs MCP smoke

### CLI smoke path

1. `sf providers login …` (or console **Settings → Providers**)
2. `sf init` (or author the three files above; `sf init --fix-model` if you connected a provider after init)
3. `sf validate --strict` and `sf ready --pipeline pipelines/hello.pipeline.yaml`
4. `sf ui` (optional but avoids depending on the headless auto-start alone)
5. `sf run --pipeline pipelines/hello.pipeline.yaml --task tasks/hello.task.yaml`

`sf run` auto-starts a background host when none is listening and prints how to open `sf ui`. `sf host status` reports the service URL and `STAGEFLOW_HOME`.

### MCP smoke path

1. Start a Host: `sf ui` or `sf mcp` (default `http://127.0.0.1:3847`)
2. Ensure/register the catalog folder (`POST /api/projects` on trusted loopback, or a prior local `sf run` ensure) — or use `project_root: "workspace"` for the workspace catalog and its starters
3. MCP: `list_catalog` with `kind: pipelines` (catalog-relative paths; absolute paths → `absolute_path_not_allowed`) → `start_run` → `wait_run`
4. Compare homes/providers with `list_catalog` with `kind: health` (`stageflow_home`, `boot_providers`) and live auth via `list_catalog` with `kind: providers`

Details: [MCP](mcp.md). Setup skill checklist: `skills/stageflow/SKILL.md`.

For MCP without the console, use `sf mcp` — see [MCP](mcp.md).

## Multi-stage pipelines

Add more stage entries to the pipeline. Use `uses:` for external stage files or inline `system_prompt` / `model`. Declare wiring on the source stage with `route`:

```yaml
id: linear
stages:
  - id: clarify
    uses: ../stages/clarify.yaml
    entry: true
    route:
      - to: design-doc
  - id: design-doc
    uses: ../stages/design-doc.yaml
```

Canonical example: [`tests/fixtures/pipelines/linear-explicit.pipeline.yaml`](../tests/fixtures/pipelines/linear-explicit.pipeline.yaml).

Multiple `to:` entries are unconditional fan-out — every listed target runs. See [`tests/fixtures/pipelines/parallel-after-clarify.pipeline.yaml`](../tests/fixtures/pipelines/parallel-after-clarify.pipeline.yaml) and [YAML catalog — route](yaml-catalog.md#route). Success vs failure uses `on:` on the source stage.

## Headless / CI

```bash
sf validate --strict --json
sf run --pipeline pipelines/hello.pipeline.yaml --task tasks/hello.task.yaml --json
```

Exit codes: `0` success, `1` failure, `2` waiting on HITL. Details in [CI / headless](ci.md).

## See also

- [YAML catalog](yaml-catalog.md) — author dialect `io` / `verify` / `on_verify_fail` and `route` / `entry` / `{ type: loop }`
- [hello-world example](../examples/hello-world/) — `task.input` ↔ entry `io.input.schema`
- [feature-loop example](../examples/feature-loop/) — pipeline `schemas:` + `$ref`
- [CLI reference](cli-reference.md) — all `sf` commands and selected env vars
- [Operator console](operator-console.md) — console navigation and settings
- [MCP](mcp.md) — Streamable HTTP tools (`sf ui` or `sf mcp`)
- [Docker and self-hosting](docker.md#pull-and-run-ghcr) — published image, Compose from a checkout, stage sandbox in Compose
- [YAML catalog — Stage MCP](yaml-catalog.md#stage-mcp) — attach project `.mcp.json` servers to a stage
- [Envelopes](envelopes.md) — what stages must emit to advance

Older catalogs: [upgrading](yaml-catalog.md#upgrading-older-catalogs) — `sf migrate-yaml` converts contract keys (`io` / `verify` / `on_verify_fail`); wiring (`needs` / `fork` / `feedback_loop`) is a hard cutover to `route` (optional `STAGEFLOW_LEGACY_YAML=0` after the contract migrate).
