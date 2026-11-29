# Update notifier and updater

Status: ready for implementation. Local spec; not published to the issue tracker.

## Problem Statement

An operator running Stageflow has no way to know that a newer version exists, short of watching the GitHub releases page or npm. When they do find out, updating is a manual, error-prone job whose steps depend on how Stageflow was installed: `docker pull` and a restart for the image, `npm install -g` for a global install, `git pull` plus a build for a checkout. Getting it wrong costs real work:

- updating while a run is in progress kills its stage workers, or worse, loads new code beside old code in the same process;
- a minor release migrates the run store forward, and the old binary then refuses to open it (`STORE_NEWER`), so "just go back" doesn't work;
- an interrupted `npm install -g` can leave a half-written package that won't start at all;
- a new release can reject configuration the old one accepted, or need a newer Node.js, so the new Host never comes up.

Operators want the console to tell them when an update exists and, where it is safe, apply it with one click, without losing runs, data, credentials or their running setup.

## Solution

The Host checks for new Stageflow releases in the background and works out how it was installed. The bottom of the console's left rail shows an **Update available** item when there's a newer stable version. Opening it shows the version, the release notes, what kind of update it is (patch or minor), and what will happen next.

What the button does depends on the detected install method:

- **npm global install** (the one-click path): the Host stops accepting new work and waits for active work to finish. It backs up every database it migrates, then hands off to a detached updater process. The updater installs the exact target version, verifies it, restarts the Host with the same launch arguments and environment, and waits for it to become ready. If any step fails, it restores the backup, reinstalls the previous version and restarts that. The console reconnects on its own and reloads on the new version, or shows why the update was rolled back.
- **Docker**: the container can't safely replace its own image. The console shows the exact `docker pull` / restart commands (and the Compose variant) with copy buttons, and offers to take a backup first.
- **Other installs** (source checkout, npx, project-local, pnpm, yarn, Volta, Windows, unwritable npm prefix, managed or hosted console): the console shows a notice and, where one is known, the right command to run. It never attempts the install itself.

The same check and apply flow is available from the CLI (`sf update`), which goes through the Host when one is running. Checks can be turned off, and are off by default in CI, managed and hosted consoles, and source checkouts.

## User Stories

### Finding out

1. As an operator, I want the console's left rail to show when a newer Stageflow version is available, so that I don't have to watch release pages.
2. As an operator, I want the rail item to stay out of the way when I'm up to date, so that it doesn't take space for nothing.
3. As an operator, I want to see the current and the new version side by side, so that I know how far behind I am.
4. As an operator, I want to read the release notes for every version between mine and the latest, so that I know what changes before I update.
5. As an operator, I want a link to the full release on GitHub, so that I can read anything the console trims.
6. As an operator, I want the console to tell me whether an update is a patch or a minor release, so that I know whether my data will be migrated.
7. As an operator, I want a clear warning that a minor update migrates the run store and can only be undone by restoring the backup, so that I'm not surprised later.
8. As an operator, I want to skip a specific version, so that I'm not nagged about a release I've decided not to take, and still see the next one.
9. As an operator, I want a "Check now" action, so that I can confirm a release I just heard about without waiting for the next background check.
10. As an operator, I want to see when the last check ran and whether it failed, so that I know whether "up to date" is real.
11. As an operator on a machine with no internet, I want failed checks to stay silent apart from the "last checked" line, so that an offline Host doesn't show errors everywhere.
12. As an operator, I want to turn update checks off in Settings, so that my Host makes no release lookups.
13. As an operator, I want an environment variable that turns checks off, so that I can disable them in images and scripts without the console.
14. As an operator running Stageflow in CI, I want no update checks by default, so that pipelines don't make extra network calls.
15. As an operator of a managed or hosted console, I want no update prompts, so that the platform, not the console user, controls versions.
16. As a contributor running from a source checkout, I want no update prompts by default, so that dev builds aren't flagged as out of date.
17. As an operator using a private npm registry or mirror, I want the check to use my configured registry, so that it works behind my firewall and sees the versions I'm allowed to install.
18. As a security-conscious operator, I want the check to send no identifiers, version, home id or project data, so that a release lookup reveals nothing about my install.
19. As an operator, I want the docs to list exactly which hosts the update check contacts, so that I can allowlist them or block them.
20. As an operator on a newer prerelease or dev build than the latest stable, I want no "update" offer, so that I'm never pushed to a downgrade.
21. As an operator, I want prereleases never offered, so that only stable releases reach me.
22. As an operator on an old Node.js, I want the console to say a release needs a newer Node.js before I try, so that I don't install a version that can't start.

### Knowing what will happen

23. As an operator, I want the console to say how it detected my install (npm global, Docker, source checkout, and so on), so that I can trust what the button will do.
24. As an operator whose install method is detected wrongly, I want to override it with an environment variable, so that the updater does the right thing.
25. As an operator, I want to be told when one-click update isn't available and why (for example "npm prefix is not writable", "Windows", "Volta"), so that I know what to do instead.
26. As an operator, I want the exact command for my install method with a copy button whenever one-click isn't available, so that I can update by hand without looking it up.
27. As a Docker operator, I want both the `docker run` and the Compose update commands with the exact version tag, so that I can update however I started the container.
28. As a Docker operator on a minor tag (for example `:0.70`), I want to be told whether a re-pull of my tag is enough or I need a new tag, so that I don't pull and get the same version.
29. As a Docker operator, I want a "Back up now" button before I swap the image, so that I can roll back after the store migrates.
30. As a Docker operator, I want the rollback steps (previous tag plus `sf restore`) shown next to the update command, so that I know how to undo it.
31. As an operator, I want to see what will block the update before I start: active runs, eval runs, agent turns, Workshop sessions, other processes using the same install, so that I can plan.
32. As an operator, I want to see runs that are waiting at HITL gates, and to know they will resume after the update, so that I don't think I'll lose them.
33. As an operator, I want to be warned that scheduled triggers, inbound channels and public chat will be offline during the restart, so that I can choose a quiet time.
34. As an operator, I want the confirmation to show the backup location and the free disk space needed, so that I know the backup will fit.

### Applying (npm global)

35. As an operator, I want one click (plus a confirmation) to update an npm global install, so that updating takes no shell work.
36. As an operator, I want the Host to stop accepting new runs, triggers and agent turns as soon as I confirm, so that no new work starts mid-update.
37. As an operator, I want the Host to wait for running stages to finish rather than kill them, so that no run is lost to an update.
38. As an operator, I want to see what the update is waiting on while it drains, so that I know why it hasn't started.
39. As an operator, I want to cancel the update while it is still draining, so that I can go back to work if it's taking too long.
40. As an operator, I want cancelling to restore normal operation straight away, so that a cancelled update leaves no trace.
41. As an operator, I want the update to stop with a clear message if work hasn't finished within a time limit, instead of forcing it, so that nothing is cut off.
42. As an operator, I want every database the Host migrates to be backed up before the install starts, so that I can always get back to the version I had.
43. As an operator, I want the update refused when there isn't enough disk space for the backup and the new package, so that a full disk doesn't break the install halfway.
44. As an operator, I want the updater to install the exact version I confirmed, not whatever is "latest" at that moment, so that a release published mid-update doesn't change what I get.
45. As an operator who installed Stageflow with a Node version manager, I want the updater to use the npm that belongs to the running Node.js, so that the update lands in the install I'm actually running.
46. As an operator, I want the updater to verify the installed version before restarting, so that a silent install failure is caught before anything restarts.
47. As an operator, I want the Host restarted with the same command, port, working directory and environment it had, so that my setup (control token, provider keys from env, bind address) keeps working.
48. As an operator who started `sf ui` in a terminal, I want the update to keep the Host in that terminal (output and Ctrl+C still work), so that my workflow doesn't change.
49. As an operator whose Host was auto-started in the background by `sf run`, I want it restarted in the background the same way, so that the CLI keeps finding it.
50. As an operator, I want the console to show progress through each step (draining, backing up, installing, verifying, restarting, checking health), so that I know it's working.
51. As an operator, I want the console to reconnect on its own while the Host restarts and reload onto the new version, so that I don't run old UI code against a new API.
52. As an operator, I want to stay signed in after the restart, so that I don't have to dig out the control token again.
53. As an operator with two console tabs open, I want both to show the same progress and only one to be able to start an update, so that two updates can't run at once.
54. As an operator, I want runs that were waiting at gates to resume after the restart, so that the update doesn't cost me in-progress work.
55. As an operator, I want a short "Updated to vX" confirmation with a link to the notes after a successful update, so that I know it worked.

### When it goes wrong

56. As an operator, I want a failed install (network drop, registry error, native module build failure) to roll back automatically, so that I'm left on a working version.
57. As an operator, I want a new version that fails to start (bad configuration, crash on boot, missing Node feature) to roll back automatically, so that a bad release doesn't leave me with no Host.
58. As an operator, I want a new version that starts but never becomes ready within the time limit to roll back, so that a hung migration doesn't leave me waiting forever.
59. As an operator, I want a slow migration on a large store not to be mistaken for a hang while the new Host is still making progress, so that big installs aren't rolled back for nothing.
60. As an operator, I want rollback to restore the databases from the pre-update backup before starting the old version, so that the old binary can open the store.
61. As an operator, I want the console to tell me, after a rollback, which step failed and the error code, so that I can report it or fix my setup.
62. As an operator, I want a log file of the whole update (npm output included, secrets scrubbed), so that I can see exactly what happened.
63. As an operator, I want clear manual recovery steps printed in the log and in my terminal when even the rollback fails, so that I'm never stuck with no way back.
64. As an operator whose machine slept, crashed or lost power mid-update, I want the next `sf` start to notice the unfinished update and tell me its state and what to do, so that I don't silently run a half-installed version.
65. As an operator, I want a CLI command that rolls back to the version and data from before the last update, with a warning about work done since, so that I can undo an update that broke something later.
66. As an operator, I want the last few update backups kept and older ones removed, so that backups don't fill my disk.
67. As an operator, I want an update refused when another Stageflow process is running from the same install (another Host on a different data directory, an IDE-launched `sf mcp`, a `sf run`), so that replacing files doesn't crash a process I can't see from the console.
68. As an operator, I want that refusal to list those processes, so that I can stop them.
69. As an operator, I want an update refused while another update is in progress, so that two installs can't race.

### CLI and automation

70. As an operator, I want `sf update --check` to print the current version, the latest version and the install method, so that I can check from the shell.
71. As a script author, I want `sf update --check --json` with stable fields and exit codes, so that I can automate checks.
72. As an operator, I want `sf update` to apply the update the same way the console does (through the Host when it's up, so draining happens), so that both paths behave the same.
73. As an operator, I want `sf update` to work with the Host down for an npm global install, so that I can update before starting the Host.
74. As an operator, I want `sf update` to print the right command and exit without changing anything for non-npm installs, so that it's never a surprise.
75. As an operator, I want `sf update --yes` to skip the interactive confirmation, so that I can update unattended.
76. As an operator, I want `sf doctor` to report the install method, update availability and any unfinished update, so that one command shows the update state.

### Security and access

77. As an operator, I want only an authenticated operator with full control to start an update, so that a chat visitor, A2A caller or read-only user can't restart my Host.
78. As an operator, I want no MCP tool and no agent tool that can start an update, so that an agent can't update the Host on its own.
79. As an operator exposing the console beyond loopback, I want the apply request to need an explicit confirmation of the exact target version, so that a forged or replayed request can't trigger an update.
80. As an operator, I want the updater never to ask for or use sudo, so that an update can't escalate privileges.
81. As an operator, I want my environment (which may hold provider keys) passed to the restarted Host in memory, never written to disk, so that updating doesn't leak secrets.
82. As an operator, I want release notes rendered as sanitized text, so that a release body can't inject script into my console.

## Implementation Decisions

### Modules

- **Release source.** A small module that, given an install method, returns the stable versions newer than the current one. It is built over an injectable `fetch` and clock.
  - For npm-based methods it reads the package's registry metadata (the `latest` dist-tag, the version list and each version's `engines.node`) from the configured registry. In order, that is: an explicit Stageflow override variable, then npm's registry setting from the environment, then the public npm registry.
  - For Docker it confirms that the target image tag is resolvable on the container registry before offering it. That covers the gap between the npm publish and the image push.
  - Release notes come from GitHub Releases for the versions in range. They're optional: a failure leaves notes empty and never blocks the offer.
  - Prereleases are never returned. Versions are compared as semver; build metadata is ignored.
- **Install environment probe.** A deep module that answers "how is this Stageflow installed, and can it update itself?" from injectable inputs: environment, platform, the realpath of the running entry, `process.execPath`, file-system existence and writability checks, and a process-list reader. It returns an install descriptor (below). Its order of precedence:
  1. an explicit install-method override variable (the published image sets it to `docker`);
  2. the existing Docker signals (`/.dockerenv`, `STAGEFLOW_IN_DOCKER`);
  3. managed or hosted console, which is notify-off;
  4. resolving the package directory from the running entry: inside the global prefix of the npm next to the running Node (npm global), a `_npx` cache path (npx), a project-local `node_modules` (project), a pnpm, yarn or bun global layout, a Volta or other version-manager shim, or a directory with `.git` and sources (source checkout);
  5. otherwise `unknown`.

  The existing telemetry install-type detection should be rebuilt on this probe so the two never disagree. Telemetry keeps its own coarse enum.
- **Update service (Host).** It owns the background check schedule, the cached status, skipped versions, the preflight, and starting the apply. It's constructed in Host bootstrap with the probe, the release source, the drain controls, the backup engine and an **update executor** port. It's the only thing the HTTP routes and the CLI talk to.
- **Update executor port.** It's the boundary between the Host and the outside world for applying an update. The production implementation writes the update journal, copies the updater into the data directory and spawns it. The test implementation records calls.
- **Detached updater.** A self-contained script with no imports from the installed package. It's copied out of the package into a per-update directory under the data directory before anything is installed, and run with the same Node binary, so replacing the package can't affect it. It drives the install, verify, restart, health check and rollback state machine, and writes the journal and the update log.
- **Console.** It adds a rail footer item and an update panel or dialog in the redesign shell (see the UI rules in `ui/AGENTS.md`), plus a reconnect-and-reload watcher used during restarts. The UI only renders what the API returns. It never decides eligibility, compares versions or picks commands.
- **CLI.** It adds a `sf update` command (`--check`, `--json`, `--yes`, `--rollback`) and adds the update state to `sf doctor`.

### Install descriptor

```ts
type InstallMethod =
  | "npm-global" | "docker" | "source" | "npx" | "project-local"
  | "pnpm-global" | "yarn-global" | "bun-global" | "version-manager-shim"
  | "managed" | "unknown";

type UpdateCapability =
  | { kind: "auto" }                                   // one-click allowed
  | { kind: "command"; reason: UpdateBlockReason; commands: UpdateCommand[] }
  | { kind: "notify"; reason: UpdateBlockReason };     // no command known
```

`UpdateBlockReason` is a closed set of public codes, for example: `docker`, `windows`, `prefix_not_writable`, `version_manager_shim`, `not_global_install`, `source_checkout`, `managed_console`, `node_engine_unsupported`, `checks_disabled`. Only `npm-global` on darwin or linux with a writable prefix (the global `node_modules` and the bin directory) can be `auto`. Windows is `command` in v1, because files that are in use can't be replaced.

### Status API

`GET /api/update` returns the cached status and never makes a network call inline:

- `current`, `latest`, `available`, `kind` (`patch` | `minor` | `major`)
- `skipped` (whether `latest` is the skipped version)
- `installMethod`, `capability`
- `nodeOk` plus the `engines.node` requirement
- `releases` (version, date, sanitized notes, URL)
- `checkedAt` and `lastCheckError` (a code, not a message body)
- `checksEnabled` and the reason when they're disabled
- the current `apply` state (from the journal) and the `lastOutcome` (succeeded, rolled back, interrupted, failed, with code and step)

`POST /api/update/check` triggers a check. It's rate-limited (at most once a minute) and returns the new status. `POST /api/update/skip` and `DELETE /api/update/skip` set and clear the skipped version.

`GET /api/update/preflight?version=` returns blockers and warnings without changing anything. Blockers include active stages, running evals, streaming agent turns, active Workshop author turns, other processes on the same install, an update in progress, low disk, Node engine and capability. Warnings include runs at HITL gates, scheduled triggers due in the next 15 minutes, active inbound channels and public chat. Also returned: the backup size estimate and free space.

`POST /api/update/apply` takes `{ version, confirm: version }`. The two must match and equal the cached `latest`, or the request gets `update_version_mismatch`. Possible responses:

- `202` with the apply state;
- `409` with `update_in_progress`;
- `412` with `update_preflight_failed` and the blockers;
- `403` with `update_not_allowed` when the capability isn't `auto`, or when the caller isn't a full-control operator.

`POST /api/update/cancel` works only during `draining`.

All of these routes need full operator control. They're refused for console sessions that aren't operators, chat visitors, A2A and agent tokens. There is no MCP tool, and none of these is added to any agent tool set.

### Apply state machine (journaled)

```
idle → preparing → draining → backing_up → handing_off
     → installing → verifying → restarting → health_check → succeeded
any failure from installing onward → rolling_back → rolled_back | failed_manual
draining → cancelled (operator cancel or drain timeout) → idle
```

- The **journal** is one JSON file in a per-update directory under the data directory. It's written atomically at every transition and records: update id, from and to versions, install method, updater pid, current step, launch spec (argv, cwd, attached or detached; never the environment), backup location, timestamps, and the final outcome code. An `update.lock` file makes sure there's one update at a time; it's separate from `host.lock`.
- **preparing / draining.** The Host calls the existing stop-accepting-work path. New runs, trigger fires, agent turns and eval runs are refused with a `host_updating` (503) error code. The Host then waits for active stages to finish, with a deadline (default 30 minutes, set by a variable), using the existing drain machinery, never the forced path. If the drain times out or the operator cancels, the update ends `cancelled` and the Host resumes accepting work. Runs waiting at gates don't block: their state is durable.
- **backing_up.** It uses the existing backup engine to copy every database the Host migrates at boot (the run store and any other SQLite database migrated at startup, such as the consumer identity database) plus Host settings, into the update directory. It leaves out credentials and artifact bytes, which migrations don't touch. Free space must be at least twice the database size plus a package-size allowance; otherwise the update fails `update_disk_low` before anything is installed. The last three update directories are kept and older ones pruned.
- **handing_off.** The Host copies the updater out of the package, then spawns it with the same Node binary and passes the full environment in memory through process inheritance. It then closes the HTTP server, closes the store, uninstalls telemetry with the existing flush, and releases `host.lock`.
  - **Attached** launch (the Host was started in a TTY): the Host process stays alive as a thin parent. It waits on the updater with inherited stdio, forwards signals, and exits with the updater's final code, so the terminal keeps the restarted Host's output and Ctrl+C.
  - **Detached** launch (background or global service): the updater is detached, logs to the update log, and the Host exits cleanly.
- **installing.** The updater runs the npm that belongs to the running Node (resolved next to `process.execPath`, not from `PATH`) with `install -g stageflow@<exact version> --no-audit --no-fund`. That npm keeps its own configuration (registry, proxy, auth), and `DO_NOT_TRACK=1` and the existing telemetry-off variables are set for the child. The install has a timeout (default 10 minutes). SIGINT and SIGTERM are deferred until the install finishes; the updater then stops without restarting and logs that it did.
- **verifying.** It runs the newly installed entry with `--version` and requires the target version. It also confirms the package's native modules load in the running Node (a version-only, no-store sanity command exposed by the CLI).
- **restarting.** The updater waits until `host.lock` is free, then relaunches with the recorded argv and cwd and the inherited environment.
- **health_check.** It polls `/readyz` until it's ready and `/livez` reports the target version. The base deadline is 120 seconds, extended while the new process is alive and reports migration progress, up to a hard cap (default 30 minutes). An exit code during the health check (`BAD_CONFIG`, `STORE_NEWER`, `CRASH`, or anything else) fails it straight away.
- **succeeded.** Success is defined as ready plus the target version. There's no automatic rollback after that point, because the new Host may already have accepted work. Recovery after that point is the manual `sf update --rollback`.
- **rolling_back.** The updater stops the new process if it's running, reinstalls the previous exact version (offline-preferred from the npm cache first, then online), verifies it, restores the databases from the backup with that version's own `sf restore` (the updater cannot import the restore engine from the package it is replacing), then relaunches and checks its health. The databases are always restored before the old version serves. If any rollback step fails, the outcome is `failed_manual`, and the log and terminal print the exact manual commands: `npm install -g stageflow@<previous>`, then `sf restore <backup>`.
- **interrupted.** At boot, the Host reads any journal not in a terminal state whose updater pid is gone. It marks it `interrupted`, shows the step and the recovery instructions in the status API, the console and `sf doctor`, and doesn't try to resume. If the package itself is broken so `sf` can't start, the docs page and the update log carry the manual recovery.

### Other processes on the same install

Preflight lists processes (darwin and linux, best-effort via the process list) whose command line points at the same package directory, other than this Host and its own stage workers. Any match blocks the update with `update_other_processes`, listing pid and command. There's no "update anyway". If the process list can't be read, the console shows a warning instead of a blocker.

### Check schedule, cache and privacy

- A first check runs about 60 seconds after boot, then every 12 hours with jitter. The result is cached in a file under the data directory, so restarts within the interval don't contact the network.
- Requests send no cookies or identifiers, no Stageflow version, no home id and no project data. They use a generic user agent. They time out after 5 seconds, aren't retried, and a failure is recorded as a code.
- Checks are disabled by a Settings toggle, by `STAGEFLOW_UPDATE_CHECK=0`, and by default when CI is detected, in a managed or hosted console, and for `source` installs. The toggle is a Host setting that the console writes.
- The hosts contacted are listed in the new docs page and in `SECURITY.md`. This is not product telemetry and adds no telemetry events in v1.

### Commands for non-auto installs

Commands are produced by the service, pinned to the exact version, and shown as text:

- npm global with an unwritable prefix: the `npm install -g` command plus a note that the operator's own privilege tool may be needed. No `sudo` is ever run.
- pnpm, yarn and bun: the matching `add -g` command.
- Docker: `docker pull <image>:<version>` plus the run or compose restart, the minor-tag note, and the rollback steps.
- source: pull, install, build and UI-build steps.
- npx and project: the command that matches their layout.

### Console behavior

- The rail footer item is hidden when no update is available, the version is skipped, or checks are disabled. It shows a dot and "Update available · vX" when one is. During an apply it shows "Updating… <step>".
- The panel shows: versions, kind, minor-update warning, release notes, install method and capability, preflight results, backup location, and buttons (Update, Copy command, Back up now, Skip this version, Check now).
- While restarting, the console polls `/livez`. When the reported version changes, it does a full reload so the new UI bundle loads. If the Host comes back on the old version with a `rolled_back` outcome, it shows the failure step and code instead. The control token survives because it lives in the data directory or the inherited environment.

### CLI contract

`sf update --check [--json]` exits:

- 0 when up to date
- 10 when an update is available
- 11 when checks are disabled
- 1 on a check error

`sf update [--yes]`:

- If a Host is running for this data directory, it goes through the Host routes and streams the steps.
- If the Host is down and the install is `auto`, it backs up, installs and verifies directly, with no restart.
- Otherwise it prints the command and exits 12.

`sf update --rollback [--yes]` restores the most recent update backup and reinstalls its from-version (Host must be down, or the CLI asks the Host to stop first). It warns that runs since the update are lost.

JSON fields and exit codes are part of the public contract (`docs/ci.md`, `docs/cli-reference.md`).

### Error codes

All are public and documented:

`host_updating`, `update_in_progress`, `update_version_mismatch`, `update_not_allowed`, `update_preflight_failed`, `update_disk_low`, `update_other_processes`, `update_drain_timeout`, `update_install_failed`, `update_verify_failed`, `update_start_failed`, `update_health_timeout`, `update_rollback_failed`, `update_interrupted`, `update_check_failed`, `node_engine_unsupported`

## Testing Decisions

Good tests here check behavior that can be seen from outside: what the API returns, what the CLI prints and exits with, what ends up on disk (journal, backup, installed version), and which process ends up serving. They don't check which internal functions were called. Nothing reaches the network or the real npm registry, and no test installs a real package globally.

**Seam 1: Host update routes** (status, check, skip, preflight, apply, cancel), exercised over HTTP against an in-process Host with:
- an injected `fetch` serving fixture registry metadata and GitHub release JSON from the local HTTP fixtures;
- an injected install-environment probe input (env, platform, entry realpath, writability, process list);
- a fake clock;
- a recording update executor.

It covers:
- version comparison (patch, minor, major, prerelease ignored, current newer than latest, build metadata);
- skip and unskip;
- the check schedule and cache across a restart;
- disabled checks (env, setting, CI, managed, source);
- the registry override precedence;
- the Docker tag-not-yet-published case;
- `engines.node` gating;
- every install method and block reason, including Volta, Windows, unwritable prefix and npx;
- command generation per method;
- preflight blockers and warnings with real runs at gates and active stages from existing runtime fixtures;
- auth (operator vs non-operator vs agent token);
- version-mismatch and replay refusal;
- the 409 for a concurrent apply;
- drain then cancel, which resumes accepting work;
- drain timeout;
- new work refused with `host_updating` during the drain;
- the backup containing every migrated database;
- `update_disk_low`;
- the journal written before hand-off;
- the interrupted-journal-at-boot report.

Prior art: the existing server route tests (backup routes, telemetry routes, provider routes), the shutdown and drain tests, the host-lock tests, and the telemetry host-facts tests for detection.

**Seam 2: the detached updater process**, run as a real child process in a temp directory against:
- a fake `npm` script placed next to a fake Node path, which can be told to succeed, fail, hang, or install a package that reports the wrong version;
- a fake Host entry, a tiny script that honors the launch argv, takes and releases a `host.lock`, serves `/livez` and `/readyz`, and can be told to exit with `BAD_CONFIG`, `STORE_NEWER` or `CRASH`, never become ready, or report slow migration progress.

It covers:
- the happy path through every step to `succeeded`;
- an install failure, which rolls back;
- the wrong installed version, which fails verification and rolls back;
- the new Host exiting with each code, which rolls back with the databases restored;
- a health-check timeout, and the extension during progress;
- a rollback reinstall failure, which ends `failed_manual` with recovery text;
- SIGINT during install, which is deferred and then stops without restart;
- attached mode keeping stdio and exit code;
- detached mode logging;
- waiting for `host.lock` release;
- the environment reaching the relaunched process without being written to disk (assert no file under the update directory contains a sentinel secret value);
- secret scrubbing of npm output in the log;
- pruning to the last three update directories.

Prior art: the global-service spawn tests and the backup and restore tests.

UI tests (`npm run ui:test`) render the rail item and panel from fixture status payloads for each state (hidden, available, skipped, command-only per method, draining with blockers, each step, rolled back, interrupted). They also test the reconnect watcher's reload-on-version-change with a fake poller. These are rendering tests only; the UI has no logic to test beyond that.

CLI tests cover `sf update --check --json` fields and exit codes, the Host-up delegation, and the Host-down npm-global path through the same fake npm. Prior art: the existing `tests/cli.*.test.ts`.

No real-registry smoke test is part of `npm test`. An opt-in, env-gated smoke test may install a locally packed tarball into a temp npm prefix to exercise the real npm.

## Out of Scope

- One-click updates for Docker by mounting the Docker socket or running a Watchtower-style companion. Command-only in v1.
- One-click updates on Windows, and for pnpm, yarn, bun, Volta and other version-manager installs. Command-only in v1.
- Updating source checkouts.
- Prerelease or `next` channels, and choosing a version other than the latest stable.
- Automatic (unattended) updates on a schedule. Every apply is an operator action.
- Automatic rollback after the new Host has become ready.
- Updating Pi, providers, browser tooling or other dependencies separately from the Stageflow package.
- Product telemetry events for update checks or outcomes.
- An MCP tool or agent tool for checking or applying updates.
- Multi-step upgrades through required intermediate versions. Migrations are cumulative today. If a release ever needs stepping, it will be added to the release source as data.
- Managed or hosted platforms, which control versions themselves.

## Further Notes

- **Biggest risks to watch in review:**
  - an updater that imports anything from the package it is replacing;
  - environment or secrets written to disk;
  - a code path that forces the drain;
  - a rollback that reinstalls the old version without restoring the databases first, which ends in `STORE_NEWER`.
- Patch versions share a schema, so a patch rollback is usually only a reinstall. Minor versions migrate forward one way. The restore step is what makes rollback safe for both, so it always runs on rollback.
- The release order in `publish.yml` is npm publish, then image push, then GitHub release. That's why Docker offers are gated on the tag being resolvable, and why release notes are optional.
- `install.sh` already resolves the package directory from the `sf` binary's realpath. The probe uses the same approach so the two agree.
- A follow-up could verify npm provenance or signatures for the target version before installing, and check the published image's cosign signature before offering a Docker update.
- Docs to add or update in the implementing change: a new user page for updates (detection, what each method does, rollback, recovery, the hosts contacted, how to turn checks off), `docs/cli-reference.md`, `docs/ci.md` exit codes, `docs/environment-variables.md`, `docs/console-settings.md`, `docs/docker.md` (update and rollback section), `docs/data-directory.md` (the per-update directory, the journal, `update.lock`), `SECURITY.md` and the README privacy section (the outbound release check).
