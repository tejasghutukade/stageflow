---
layout: default
title: Updates
---

# Updates

The Host can look up newer **stable** Stageflow releases in the background and, on an npm global install on macOS or Linux with a writable prefix, apply them from the console or through `sf update`. Pipeline runs, agents, and your data stay on the same machine; the updater never runs `sudo` and never uses product [telemetry](telemetry.md).

## At a glance

| Question | Answer |
|----------|--------|
| Where do I see it? | Console left rail footer **Update available · vX** (hidden when up to date, checks are off, or you skipped the version). **Settings → Updates** for the check toggle, **Check now**, and **Unskip**. While an apply runs, the rail shows **Updating…** and the current step. |
| What is one-click? | Only **npm global** on **darwin** or **linux** when the global `node_modules` and `bin` directories are writable. Everything else gets pinned shell commands (Docker pull/restart, `pnpm`/`yarn`/`bun` globals, source checkout steps, or a notice when no command is known). |
| Patch vs minor? | **Patch** — schema usually unchanged; rollback is often reinstall-only. **Minor** — the run store may migrate forward one way (`STORE_NEWER` if you downgrade without restoring). The panel warns before a minor apply; always take the backup. |
| What blocks an apply? | Active stages, eval runs, streaming agent or Workshop turns, another update, low disk, unsupported Node for the target, other processes using the same package install, or a non-auto install. Warnings (HITL gates, triggers due soon, inbound channels) do not block. |
| CLI | `sf update --check`, `sf update [--yes]`, `sf update --rollback [--yes]`. Exit codes: [CI — `sf update`](ci.md#sf-update-apply-and-rollback). |
| Not telemetry? | Release lookups send **no** Install ID, version, home id, or project data. They are **off** unless you turn checks on (and off automatically in CI, managed consoles, and source checkouts). See [Network and privacy](#network-and-privacy). |

## Console

Open the rail item or **Settings → Updates → Release notes and update** for the same panel:

- Current and latest version, **patch / minor / major** kind, and whether the target satisfies `engines.node` on this machine.
- Sanitized release notes for each stable version between yours and latest, plus a link to the GitHub release.
- Detected **install method** and whether one-click is available (`auto`, `command` with copy buttons, or `notify`).
- **Preflight** blockers and warnings, backup size estimate, and free disk space.
- Actions: **Update** (npm global one-click), **Copy command**, **Back up now**, **Skip this version**, **Check now**, **Cancel** (only while draining).

During restart the console polls `/livez`; when the version changes it reloads so UI and API match. A `rolled_back` outcome shows which step failed and the error code. When a control token is on, it survives (data directory or inherited environment).

Full-control operator auth is required for check, skip, preflight, apply, and cancel. Visitors, read tokens, A2A, and agents cannot start an update; there is no MCP tool for updates.

## Install detection and override

Detection order:

1. `STAGEFLOW_INSTALL_METHOD` when set to a valid method (`npm-global`, `docker`, `source`, `npx`, `project-local`, `pnpm-global`, `yarn-global`, `bun-global`, `version-manager-shim`, `managed`, `unknown`). Invalid values are ignored but reported in status.
2. Docker signals (`/.dockerenv`, `STAGEFLOW_IN_DOCKER=1`).
3. Managed or hosted console (`STAGEFLOW_PLATFORM_URL` or hosted console env).
4. Package directory from the running `sf` entry: npm global prefix, npx cache, project `node_modules`, pnpm/yarn/bun global layouts, Volta or other version-manager shims, or a `.git` source tree.
5. Otherwise `unknown`.

The published Docker image sets `STAGEFLOW_INSTALL_METHOD=docker`. Details: [Environment variables](environment-variables.md#host-and-network).

| Method | One-click | What you get |
|--------|-----------|--------------|
| `npm-global` (writable prefix, not Windows) | Yes | Host drain, backup, detached updater, restart, health check; automatic rollback on failure |
| `npm-global` (Windows or unwritable prefix) | No | `npm install -g stageflow@<version>`; you run privilege tools yourself — Stageflow never invokes `sudo` |
| `docker` | No | Pinned `docker pull` / Compose or `docker run` restart, minor-tag notes, rollback commands — [Docker — Updating](docker.md#updating-and-rolling-back) |
| `source` | No | `git pull`, `npm install`, `npm run build && npm run ui:build` |
| `pnpm-global` / `yarn-global` / `bun-global` | No | Matching global add command |
| `npx` / `project-local` | No | Pinned install or `npx` invocation |
| `version-manager-shim` | No | npm global command with a note to use the Node install you run |
| `managed` | No | Checks off; platform controls versions |
| `unknown` | No | Notice only |

Docker offers appear only after the target tag resolves on `ghcr.io` (npm may publish first).

## One-click apply (npm global)

After you confirm the exact target version:

1. **Preparing / draining** — The Host stops accepting new runs, trigger fires, agent turns, and eval runs (`503` `host_updating`). It waits for **active stages** to finish within `STAGEFLOW_UPDATE_DRAIN_MS` (default 30 minutes). It does **not** signal or kill stage workers. Runs at HITL gates do not block. Cancel during drain returns to normal immediately; drain timeout ends the apply as `cancelled` with code `update_drain_timeout`.
2. **Backing up** — Copies every SQLite database migrated at Host boot (run store and consumer identity when present) and `settings.json` into the update directory. Credentials and artifact bytes are excluded. Requires free space ≥ 2× database size plus a package allowance (~200 MiB); otherwise `update_disk_low`.
3. **Handing off** — Copies the detached `updater.mjs` into the update directory, spawns it with the **same Node binary**, passes environment through process inheritance (never written to disk), releases `host.lock`, and exits or stays as a thin parent when the Host was started in a TTY.
4. **Installing** — Runs the **npm next to `process.execPath`** (`lib/node_modules/npm/bin/npm-cli.js`, not `npm` on `PATH`) with `install -g --prefix <the running install's prefix> stageflow@<exact version> --no-audit --no-fund`, so the update lands in the install that is running even under Homebrew or several nvm versions. The install uses that npm's own configuration (registry, proxy, auth); `STAGEFLOW_NPM_REGISTRY` only changes where the release check looks.
5. **Verifying** — Confirms `--version` matches the target and native modules load.
6. **Restarting** — Waits for `host.lock`, relaunches with the recorded argv, cwd, and inherited environment (attached or detached as before).
7. **Health check** — Polls `/readyz` and `/livez` until ready and version matches (base 120 s, extended while migration progress is reported, hard cap default 30 minutes).

Failure from installing onward triggers **rolling back**: stop the new process, `sf restore` the backup, reinstall the previous exact version, verify, restart, and health-check again. Success after ready is not auto-rolled back; use `sf update --rollback` if something breaks later.

## Minor vs patch and the store

Releases are compared as semver; prereleases are never offered. If your build is newer than latest stable, no downgrade is offered.

Patch releases typically share schema. Minor releases may migrate `state.db` forward. The old binary then refuses with `STORE_NEWER` unless you restore the pre-update backup. The updater always restores databases on automatic rollback.

## Rollback and recovery

| Situation | What to do |
|-----------|------------|
| Automatic rollback | Console or `sf update` shows `rolled_back` with step and code. You stay on the previous version with data restored. |
| After a successful update | `sf update --rollback` (Host must be stopped, or stop it first). Reinstalls `fromVersion` and restores the newest qualifying backup; work after the update is lost. |
| `failed_manual` | Automatic rollback failed. Follow `recoveryInstructions` in status, journal, or `update.log` (typically `npm install -g stageflow@<previous>` and `sf restore <backup>`). |
| Interrupted at boot | Host marks a non-terminal journal whose updater pid is gone as `update_interrupted`, with step and recovery text in the console, `GET /api/update`, and `sf doctor`. It does not resume the half-finished install. |
| Host-down npm apply | `sf update` without a running Host backs up and installs but does **not** restart the Host; start with `sf ui` or `sf mcp` yourself. |

## On disk

Under `$STAGEFLOW_HOME` (see [Data directory](data-directory.md)):

| Path | Role |
|------|------|
| `update-cache.json` | Cached check result so restarts within the interval do not hit the network |
| `update-skip.json` | Version you chose to skip |
| `update.lock` | One apply at a time (separate from `host.lock`) |
| `updates/<update-id>/` | Per apply: `journal.json`, `updater.mjs`, `update.log`, `backup.tar.gz`, optional `progress.json` |

The Host keeps the current update directory, the **three newest successful updates** (the backups `sf update --rollback` can restore) and the **three newest other attempts** (cancelled, failed or rolled back, for their logs), and deletes the rest. `journal.json` records id, versions, step, launch spec (argv, cwd, attached/detached — **not** environment), backup path, and outcome. Secrets in npm output are scrubbed in `update.log`.

## Turning checks off

Checks are **on** by default except:

- `STAGEFLOW_UPDATE_CHECK=0`
- Settings → Updates switch off (`updateCheckEnabled` in Host settings)
- `CI=true` (from install env snapshot, not live env)
- Install method `managed`
- Install method `source`

When checks are off, the rail item stays hidden and `sf update --check` exits `11`.

Manual **Check now** is rate-limited to once per minute (`update_check_rate_limited`).

Background schedule: first check ~60 seconds after boot, then every 12 hours with jitter.

## Network and privacy

This is **not** [product telemetry](telemetry.md). No telemetry events are sent for update checks in v1.

| Host | When | What is sent |
|------|------|----------------|
| npm registry (`https://registry.npmjs.org` or [configured registry](environment-variables.md#host-and-network)) | All installs that check releases | GET packument for the `stageflow` package. No cookies. **User-Agent:** `StageflowUpdateCheck/1` only. No Stageflow version, home id, Install ID, or project data. |
| `ghcr.io` (`/token`, then `/v2/.../manifests/<tag>`) | Docker install method only | Anonymous token request and manifest HEAD/GET to see if the image tag exists. Same User-Agent; no identifiers. |
| `api.github.com` (`/repos/tejasghutukade/stageflow/releases`) | When an update is offered | Release metadata for notes and links. Failure leaves notes empty; it never blocks the offer. Same User-Agent; no identifiers. |

Requests time out after 5 seconds, are not retried, and failures are recorded as a code (`update_registry_timeout`, `update_registry_error`, `update_check_failed`) on `lastCheckError`.

To block lookups entirely, turn checks off as above. Allowlisting: only these hosts; your registry mirror counts if you set `STAGEFLOW_NPM_REGISTRY` or npm's registry env vars.

## Error codes

Preflight, apply, check, and updater outcomes use the codes in [CI — update exit codes and errors](ci.md#sf-update-apply-and-rollback). `sf doctor` reports install method, cached availability, and interrupted updates without network access.