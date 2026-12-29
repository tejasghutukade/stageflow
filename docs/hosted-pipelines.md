# Hosted pipelines: remaining work

Store-backed pipelines and tasks (`createHost({ pipelineDefinitions: "store", taskDefinitions: "store" })`) are described in [Embedding a Host](embedding-a-host.md#where-pipeline-and-task-definitions-live). This note is the design for the rest of GitHub issue 349. None of the items below is implemented.

## Publish a revision from a local project to another Host

A local Host already compiles a pipeline into a content-hashed revision and stores the source text next to it. Publishing to another Host should send that revision, including the skill files a run needs, to the target Host's revision store under the target owner.

- The operator (or an explicit API/CLI action) chooses the pipeline, the target Host, and the target owner. Nothing is published as a side effect of `sf run` or of editing files.
- The payload is the revision hash, the compiled pipeline, and the exact source text of every file in the revision key, plus skill file contents keyed by the same catalog paths. The target stores the revision if the hash is new, and points a named channel at it when asked.
- Tasks are not part of a pipeline revision. Each run on the target carries its task YAML in the start request, as a local Host already stores the task text on the run.
- The target does not read the publisher's disk. After publish, a run on the target pins the stored revision.

## Portable references

A pipeline or task written on one machine often names local checkout paths, secret files, and connection ids that exist only there.

- Repository bindings use a repository URL (and optional ref), not a local checkout path. A task that still names a local path is refused at publish and at start on the target, with the path and the field named in the error.
- Secrets and channel connections are matched by name in the target owner's account. A missing name fails validation before the run starts; the error names the missing secret or connection and does not include secret values.
- Model ids stay as authored. See the open question below.

## Revision cleanup

Revisions are kept forever today. `sf runs gc` and deleting a run do not remove them.

- A revision may be deleted only when no run of that owner records its hash and no channel of that owner points at it.
- Retention is configurable (a duration, or "keep forever"). The default stays "keep forever" until an operator sets a window.
- Cleanup is per owner. Another owner's pin or channel does not keep this owner's row, and this owner's cleanup does not touch another owner's rows.
- A run whose revision was removed still fails with `RUN_REVISION_MISSING`; it does not fall back to files.

## Open questions

**Is publishing explicit only, or can a local Host run directly on a hosted one?**

Recommendation: explicit publish only. A direct run would send the local project's files, checkout paths, and credentials to the other Host on every start, and would hide which revision the hosted run actually used. An explicit publish records the hash, lets the operator inspect what was sent, and lets later runs pin that hash or a channel.

**How are models that the target account does not have handled?**

Recommendation: fail validation with the missing model id, the same way a local Host fails a stage whose model is not available. Do not substitute another model. A later publish option may map model ids, but only when the operator supplies the map; an unmapped missing id still fails.
