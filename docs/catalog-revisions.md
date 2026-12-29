# Catalog revisions

A **pipeline revision** is the compiled, immutable form of one pipeline and the catalog files it was built from, named by a content hash. The same files always give the same hash, on any Stageflow version. Code: `src/catalog/revision.ts`.

A run pins the revision it starts on, and every later read of that run's pipeline comes from the stored revision. See [How runs use revisions](#how-runs-use-revisions).

## What a revision is

- `key`: what the hash covers (below).
- `hash`: `"sha256:"` plus the hex SHA-256 of the canonical JSON of `key`.
- `compiled_by`: the Stageflow version that compiled it. Informational, not hashed.
- `compiled`: the loaded pipeline (every path catalog-relative, no host paths) and its DAG snapshot. It is stored next to the hash and reused when the hash is seen again; it is not hashed.

`compilePipelineRevision` also returns `sources` next to the revision: the exact text of every file in `key.files`, so a revision can be compiled again without the original disk.

A revision does **not** include tasks, skills, models or MCP servers. Those are resolved per run and recorded in the run manifest. `model` stays as authored. The run snapshot is the revision plus that manifest: see [How runs use revisions](#how-runs-use-revisions).

## The key

```ts
{
  revision_format: 1,
  kind: "pipeline",
  pipeline_id: string,
  entry: CatalogPath,            // the pipeline file
  files: { path, sha256 }[],     // sorted by path, no duplicates
}
```

`files` lists every file the compiler read while loading the pipeline: the pipeline file, `include: local:` fragments, `uses:` stage files, function definitions and `stageflow.yaml` when read. Each `sha256` is of the exact UTF-8 text, with no line-ending or whitespace normalisation.

Worked example, a pipeline with one stage file:

`p.pipeline.yaml`:

```yaml
id: p
stages:
  - id: s
    uses: s.yaml
```

`s.yaml`:

```yaml
id: s
system_prompt: Say hello.
```

The canonical JSON of the key (keys sorted, arrays keep their order, no whitespace):

```json
{"entry":"p.pipeline.yaml","files":[{"path":"p.pipeline.yaml","sha256":"950ba7b4c29878a14f3ab88aba4f569b8f5dc1964a7703feba520e77a2fb0050"},{"path":"s.yaml","sha256":"99f861850b4a8d587d98d52030862880eea8669468d2243bd472c69c3862c8d6"}],"kind":"pipeline","pipeline_id":"p","revision_format":1}
```

The hash is `sha256:` plus the SHA-256 of that string:

```text
sha256:ac07ecd3e467d5453b8965aa7f386119b13eb7ace909606bf783a9766c95a8d0
```

## What changes a hash

- Any byte of any file that was read, including a YAML comment.
- A file being added to or removed from the read set (for example a new `include`).
- `revision_format`, which is bumped only when the key's shape changes.

It does not change when a file that was not read changes, or when Stageflow is upgraded.

## Limits

Only reads are hashed; `exists` and `list` probes are not. Adding a file the compile only probes for, such as a higher-precedence function file or a `stageflow.yaml` with model defaults, does not change the hash until something it reads changes.

`requireIo` is not part of the key: the same files compiled with different `requireIo` values give the same hash.

## How runs use revisions

**Pinning.** When a run starts (from the console, MCP, `sf run` or a trigger), Stageflow validates the pipeline as before, then compiles it into a revision, stores it and records its hash on the run (`catalog_revision`). That includes a pipeline file and an inline pipeline body, including a single-stage `standalone-<id>` run. Starting the same unchanged files twice stores one revision; both runs record the same hash. Revisions are stored per owner in the run store database (`catalog_revisions`), so backup and restore of the database include them. An inline revision uses the catalog path `_inline.pipeline.yaml` as its entry; that name is not a project file, and the run does not appear in the Pipelines or Tasks lists.

**Resume and retry.** Answering a gate, resuming, retrying a stage and every stage worker read the pipeline from the stored revision. They do not read the pipeline, `uses:` or `include:` files again. Editing a stage prompt, deleting a stage file or changing a function while a run waits does not change that run. A new run picks up the edits and gets a new hash.

**Queued runs.** A run that waits in the admission queue is pinned when it is queued. When it starts, it runs that revision, even if the files changed while it waited.

**Task.** The task is always the text stored on the run when it started, for pinned and older runs alike. `task_path` is kept only for display.

**Functions.** Function checks and function routes use the function definitions stored in the revision. When a run first needs a function, it is pinned to the definition from the revision's files, even if the file on disk has changed since. A function the revision does not contain fails the check with `function.missing`; the disk is not read. The project's function history gains a revision when the pinned text was never seen before, but its current revision does not move.

**Missing revision.** If a pinned run's revision is not in the store, the run fails with `RUN_REVISION_MISSING` (a failed stage event with that reason, including when the Host recovers a stalled run at startup). It never falls back to the files.

**Inline pipelines.** A pipeline body sent with the request is compiled into a revision the same way as a file. Function definitions the body uses are read at pin time and stored in the revision `sources`. Retry and resume use that revision. The stored `pipeline_body` remains for display and for older inline runs that have no revision.

**Skills.** The first stage of a run to open stores every skill the run's stages name, from any origin, including the `browser` skill for browser stages. Later stages, retries and resumes use that copy, so editing or deleting a skill does not change the run. A queued run stores its skills when its first stage opens. The copy keeps exact file bytes and the executable bit. It lives in the run workspace, and the run manifest records only its hash, file names and digest. A checkout skill still needs workspace trust on every attempt.

Some skill files are not stored:

- A file that holds a credential is read from the installed skill on every attempt: by name (`.env`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `.netrc`, `credentials.json`, `secrets.yaml` and similar), or because it contains a private key, a token, or a secret the Host knows. If that file is `SKILL.md` and the skill is no longer installed, the retry fails.
- A skill over 5 MiB or 500 files, or with a link that leaves its folder, is not stored. A retry uses the installed skill only if it is unchanged, and fails otherwise.

The same applies when a stored copy is missing or was altered. Older manifests without a stored copy resolve skills from disk.

**Models and settings.** After a stage resolves its model, the manifest records its `provider/model` and thinking level. Retry and resume of that stage ask for the same ones. If the model is no longer available, the stage fails with an error that names it. A stage that has not run yet resolves its frozen pipeline model when it first opens. The Claude agent backend does not report a resolved model, so it uses the model frozen in the revision.

**MCP server setup.** The first attempt of a stage records each server's `cwd` as written in the catalog, a hash of its command or url, and a hash of its `args` (before `${VAR}` is filled in). A retry needs the server still in the catalog with the same command or url (userinfo and query are ignored) and the same `args`: current credentials are never sent somewhere the run did not start with. Otherwise the stage fails with `mcp_setup_changed`, naming the server; restore the entry and retry, or start a new run. `env` and `headers` are always current. A token in `args` that Stageflow recognises can be rotated; any other edit to `args` counts as a change.

**Secrets and credentials.** Secret values from `env`, headers and declared secrets are not stored in the manifest, and redaction still applies on write and on read. A revision holds the pipeline body and function sources as authored, so do not write a credential into them.

**Older runs.** A run started before this version has no revision. It keeps reloading its pipeline from `pipeline_path`, or from the stored inline body, as before. A pipeline file outside the project folder cannot be named by a catalog path, so a run on one is not pinned and behaves the same way.

**Where it shows.** `sf runs show` prints a `Revision:` line (first 12 hex characters, or `none`), `sf runs show --json` and run detail carry `catalog_revision`, and the console run header shows the short hash with the full hash as a tooltip. Run lists do not change.

### Limits

- Revisions are kept forever. `sf runs gc` and deleting a run do not remove them yet.
- Triggers, email rules and A2A publications can name a pipeline revision or a published channel and run it instead of the files. Agent schedules, web chat and channels can pin an agent revision the same way. See [Revisions and channels](yaml-catalog.md#revisions-and-channels).
- A pipeline file outside the project folder is still not pinned.

## Viewing and saving a run's snapshot

The run page's **Snapshot** button shows the files the run used, read from the store, so they stay readable after the files are edited or deleted. It reads `GET /api/runs/<id>/catalog-snapshot` (read scope). Each file has a `disk_status` against the run's project root as it is now: `unchanged`, `modified`, `missing`, or `unchecked` when that root is not one of your catalog roots or the file cannot be read. An inline run shows its stored pipeline body as YAML under the default save path. Secret-shaped values are redacted. A run with neither a revision nor an inline body answers `404 run_catalog_snapshot_unavailable`.

A run started with an inline pipeline can be saved as a pipeline file and a task file with `POST /api/runs/<id>/save-catalog` (drive scope). The body is optional: `pipeline_path` (ends `.pipeline.yaml`), `task_path` (ends `.task.yaml`) and `project_root` (default: the run's). It only creates files. It answers `201` with `project_root`, `pipeline_path`, `task_path` and `warnings`; skills passed to `start_run` are not saved, and a warning says so. When either file cannot be written, neither is kept. Errors: `run_save_catalog_not_inline` (409), `run_save_catalog_invalid_path` (400), `catalog_file_exists` (409), `run_save_catalog_write_failed` (409), and the catalog path and validation codes.
