# Catalog revisions

A **pipeline revision** is the compiled, immutable form of one pipeline and the catalog files it was built from, named by a content hash. The same files always give the same hash, on any Stageflow version. Code: `src/catalog/revision.ts`.

Revisions are internal for now: nothing stores them and runs do not use them yet.

## What a revision is

- `key`: what the hash covers (below).
- `hash`: `"sha256:"` plus the hex SHA-256 of the canonical JSON of `key`.
- `compiled_by`: the Stageflow version that compiled it. Informational, not hashed.
- `compiled`: the loaded pipeline (every path catalog-relative, no host paths) and its DAG snapshot. It is stored next to the hash and reused when the hash is seen again; it is not hashed.
- `sources`: the exact text of every file in `key.files`, so a revision can be compiled again without the original disk.

A revision does **not** include tasks, skills, models or MCP servers. Those are resolved per run and recorded in the run manifest. `model` stays as authored.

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

```json
{"entry":"p.pipeline.yaml","files":[{"path":"p.pipeline.yaml","sha256":"<sha of p.pipeline.yaml>"},{"path":"s.yaml","sha256":"<sha of s.yaml>"}],"kind":"pipeline","pipeline_id":"p","revision_format":1}
```

Keys are sorted, arrays keep their order. The hash is `sha256:` plus the SHA-256 of that string.

## What changes a hash

- Any byte of any file that was read, including a YAML comment.
- A file being added to or removed from the read set (for example a new `include`).
- `revision_format`, which is bumped only when the key's shape changes.

It does not change when a file that was not read changes, or when Stageflow is upgraded.

## Limits

Only reads are hashed; `exists` and `list` probes are not. Adding a higher-precedence function file without touching anything the compile read does not change the hash until something it reads changes.
