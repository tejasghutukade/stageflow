---
layout: default
title: Hitl
---

# Human-in-the-loop (HITL)

Stages can pause for **operator input** via the `ask_operator` Pi tool. The operator console (or a resumed worker) supplies answers; the stage continues until it calls `emit_stage_envelope`.

HITL is optional — pipelines with no `ask_operator` calls run fully headless.

A stage does not receive the control token. Its cache, temporary and working directories are inside the data directory (`~/.stageflow` by default, `/data` in Docker), and an unsandboxed stage runs as your user, so it can find and read the token file. Use the stage container sandbox (`STAGEFLOW_STAGE_CONTAINER_IMAGE`) when a stage runs untrusted code.

Agents (not pipeline stages) have their own approval gate: a call to an `ask_first` tool, and every `bash` call, pauses the agent until someone decides. Those approvals appear in the Inbox next to pipeline gates and can be decided from the console, CLI, MCP or an allowed channel. See [Agents](agents.md#runtime).

## Gate kinds

Declared in stage YAML as `gate_kinds`:

| Kind | Purpose |
|------|---------|
| `free_text` | Open-ended operator reply |
| `confirm` | Accept/reject confirmation (yes/no is a UI label only) |
| `multi_question` | Batch of sub-questions (each sub-question has its own kind) |
| `artifact_backed` | Operator reviews one or more artifact paths before accepting |

| `gate_kinds` value | Registers `ask_operator`? |
|--------------------|---------------------------|
| omitted | **no** |
| `[]` | **no** (explicit off) |
| non-empty list (e.g. `[confirm]`) | **yes** — kinds are the allowlist |

Allowed values are the catalog enum `STAGE_GATE_KINDS` (`src/types/stage.ts`). `gate_kinds` documents intent and catalog membership. Runtime does **not** require each `ask_operator` kind to be a subset of the declared list.

Canonical `confirm` answers use `decision: "accept" | "reject"`.

Canonical exercise stage: [`tests/fixtures/stages/hitl-four-kinds.yaml`](../tests/fixtures/stages/hitl-four-kinds.yaml) — walks all four kinds in order.

Plan review with artifact gate: [`tests/fixtures/stages/plan-review.yaml`](../tests/fixtures/stages/plan-review.yaml).

## Emit-phase verify

`gate_kinds` alone does not stop a stage from calling
`emit_stage_envelope` with `status: "success"` before the operator has actually
answered — and omitting `gate_kinds` (or setting `gate_kinds: []`) means
`ask_operator` is not registered at all. To make a gate load-bearing *this attempt*, declare it on body `verify`
(`type: gate`; omitted `when` defaults to `[emit]`):

```yaml
id: plan-review
gate_kinds: [artifact_backed]
verify:
  - id: plan-approved
    type: gate
    kind: artifact_backed
system_prompt: |
  Write plan.md, ask_operator artifact_backed, emit on accept.
model: anthropic/claude-sonnet-4-5
```

With this declared, a success emit is rejected (`isError`, no `terminate` — the agent
retries in the same turn) unless the *last* `artifact_backed` exchange this attempt is
`decision: "accept"`. `verify` also has `type: artifact` with `when: [emit]` for
requiring a named artifact basename in `envelope.artifacts`; see
[Envelopes — emit-phase verify](envelopes.md#verify-emit) for the full check-type
table and how this differs from after-phase items in
[Verified Stage Execution](verified-stage-execution.md).

## `ask_operator` contract

Params and answers (`src/tools/askOperator.ts`). Optional `id` on the prompt becomes `promptId` on the answer.

| Kind | Params | Answer |
|------|--------|--------|
| `free_text` | `message`, optional `id` | `{ kind, promptId, text }` |
| `confirm` | `message`, optional `id` | `{ kind, promptId, decision: "accept" \| "reject", text? }` |
| `artifact_backed` | `message`, non-empty `artifacts[]`, optional `id` | `{ kind, promptId, decision: "accept" \| "reject", text? }` |
| `multi_question` | `questions[]` of `free_text` or `confirm` only (nested `multi_question` / `artifact_backed` rejected) | `{ kind, promptId, answers }` — one entry per sub-question |

### Gate handoff {#gate-handoff}

For a stage with a `browser`, the Host adds optional fields to every pending prompt. They are never part of the `ask_operator` params, and the agent cannot set them.

| Field | Meaning |
|-------|---------|
| `handoff` | `{ kind: "local_window" }` (the operator uses the browser window on the Host's screen) or `{ kind: "live_view", url }` (the console shows the browser in the gate; `url` is a stable path under `/api/runs/<run>/stages/<stage>/live-view`, never a token). See [Browser sessions: live view](browser.md#live-view). |
| `site` | Host of `browser.check.url`, else the first `allow_domains` entry, else the host of `browser.login_url` |
| `profile` | Browser profile name (never a path) |

Prompts from stages without `browser`, and gates stored before this field existed, omit all three and stay valid. See [Human login stage](yaml-catalog.md#browser-human-login).

## Operator flow

1. Stage agent calls `ask_operator` with a `kind` and message (and `artifacts` for `artifact_backed`)
2. Run enters **waiting** state
3. Operator replies in the console (select the stage in the run — or open `#/runs/<runId>/stages/<stageId>` — and use the answer panel), via MCP `answer_gate` while `sf ui` or `sf mcp` is running, or via `sf runs answer` when the host is down. The Inbox (**Needs you**) can also answer eligible gates.
4. Stage agent continues; may call `ask_operator` again or finish with `emit_stage_envelope`

An answer is limited to 64 KiB of JSON. A larger one is refused with HTTP `400` (`POST /api/runs/{runId}/stages/{stageId}/answer`), MCP `answer_gate` `status: 400`, or `sf runs answer` exit `1`; the error message starts with `ANSWER_TOO_LARGE`. The limit applies when an answer is submitted; an answer stored before the limit existed still replays on resume. The worker receives the answer on its stdin, not in its arguments. `POST /api/runs/{runId}/stages/{stageId}/answer` returns `202` once the resume worker has acknowledged the answer (within about 2 seconds); the stage continues in the background.

`ask_operator` **does not** complete the stage — only `emit_stage_envelope` does.

## CLI behavior

### Default: park on wait

```bash
sf run --task tests/fixtures/tasks/sample.task.yaml --pipeline tests/fixtures/pipelines/plan-review-proving.pipeline.yaml
```

When a stage waits on a terminal, `sf run` asks in place. The answered stage shows `accepted` or `rejected` and the timeline keeps moving while the rest of the run finishes. A confirm gate offers `1  accept` and `2  reject`. An artifact gate prints the file path, then the same choice. A free-text gate reads a line. A multi-question gate asks each part in order. Cancel, `--json`, or a non-terminal still exits **`2`**: the timeline shows the question under that stage, and the receipt prints the question, the run id, `sf runs show`, `sf runs answer`, the console URL, and the run folder. Continue with `sf runs waiting` / `answer` / `wait` (host down), or from the console / MCP while a host is up. On a terminal, `sf runs answer` without `--answer` asks the same way. See [CLI reference — `sf runs`](cli-reference.md#sf-runs).

JSON with `--json`:

```json
{
  "ok": false,
  "outcome": "waiting",
  "runId": "…",
  "runDir": "…"
}
```

### `--skip-gates`

```bash
sf run --task tests/fixtures/tasks/sample.task.yaml --pipeline tests/fixtures/pipelines/plan-review-proving.pipeline.yaml --skip-gates
```

`--skip-gates` fires when the stage **enters wait** via `ask_operator`, not merely because `gate_kinds` is declared. The worker **fails immediately** with reason `skip-gates: stage requested wait`. Exit code **`1`**, not `2`.

Use in CI when HITL must not block the job — but the run will not get operator answers. Pipelines with **no** HITL never need this flag.

On a mixed pipeline (some stages with gates, some without), default behavior parks the whole run at the first `ask_operator` wait; `--skip-gates` fails at that wait instead.

## Exit codes (summary)

| Code | CLI `sf run` | Stage worker |
|------|--------------|--------------|
| `0` | Succeeded | Stage succeeded |
| `1` | Failed / busy / skip-gates | Stage failed |
| `2` | Waiting on operator | Stage waiting |

`sf validate` never exits `2`.

## Declaring gates in YAML

```yaml
id: plan-review
gate_kinds:
  - artifact_backed
system_prompt: |
  Write plan.md, ask_operator artifact_backed, emit on accept.
model: anthropic/claude-sonnet-4-5
```

`gate_kinds` declares which HITL kinds the stage may use. Omitting the field or setting `gate_kinds: []` does **not** register `ask_operator`; only a non-empty list does. Runtime enforcement of waits is via actual `ask_operator` calls in the agent session.

## Console reply

Open `sf ui`, go to **Inbox** (waiting count badge, **Needs you** tab) or **Pipeline runs**, open the run, and select the waiting stage — or open `#/runs/<runId>/stages/<stageId>`. The answer panel appears in the stage workspace. In the Inbox, press **1** to Accept, **3** to Reject (when the gate allows it) and **N** to write a note. See [Inbox](console-inbox.md) and [Pipeline runs](console-runs.md).

Answers go to the **selected** stage instance id. The Inbox shows the first waiter (`waiting_stage_id`) even when several clones wait — the same as dual named-sibling wait. Open the run and select the other clone to answer it. Waiting-card copy keeps the raw `waiting_stage_id`.

An `interrupted` stage (Host shutdown or orphan reconcile) is **not** a HITL wait — there is no `ask_operator` prompt. Resume the same attempt with **Resume session** in the console, MCP [`stage_action` with `action: resume`](mcp.md#runs-files-and-control), or `sf runs resume`. Do not use `answer_gate` / `sf runs answer`.

See [Pipeline runs](console-runs.md#run-detail-runsrunid).

## MCP

Use `list_waiting` / `answer_gate` and `wait_run` over the `/mcp` endpoint while `sf ui` or `sf mcp` is running — see [MCP](mcp.md#runs-files-and-control) for the compose loop (`wait_run` → `answer_gate` → `wait_run`). When `waiting_kind` is `feedback_loop_decision`, use [`decide_feedback_loop`](mcp.md#decide_feedback_loop) instead of `answer_gate` (host-down: [`sf runs feedback-decide`](cli-reference.md#sf-runs-feedback-decide)). Operator replies remain available in the console. Console, MCP, and mutating `sf runs` verbs all operate through the same shared global Stageflow service — running one does not block the others.

When no host is up, the same loop is `sf runs waiting` / `answer` / `wait` (or `sf runs feedback-decide` for an exhausted feedback loop). Mutating `sf runs` verbs (`answer`, `retry`, `resume`, `abandon`, `start_run` with `from_run`, `recover`) are HTTP clients of the shared global Stageflow service: they auto-start it if nothing is listening yet and use it as-is if `sf ui`/`sf mcp` is already running — there is no host-up/host-down conflict to avoid. Read verbs (`waiting`, `wait`, `show`, `list`, `verify`) read through the running Host when one is up, so they see the stores it runs on, and read `state.db` only when no Host is running. After `sf run` exit `2`, list waiting gates, answer, then wait — do not treat `answer` `{ "ok": true }` as terminal. See [CLI reference — `sf runs`](cli-reference.md#sf-runs).

When a coding-agent host is driving the run (the `stageflow-operate` skill), a mappable gate is presented on that host's native question UI when one exists, then submitted with `answer_gate` (host up) or `sf runs answer --json` (host down). Open-ended `free_text` and hosts without a picker stay in chat. A representable `multi_question` is one picker call, not sequential cards. See [`skills/stageflow-operate/references/native-question-ui.md`](../skills/stageflow-operate/references/native-question-ui.md).

## See also

- [Envelopes](envelopes.md) — completing a stage after gates; [emit-phase verify](envelopes.md#verify-emit) for making a gate load-bearing
- [CI / headless](ci.md) — `--skip-gates` in automation
- [YAML catalog](yaml-catalog.md) — `gate_kinds` and `verify` fields
- [`examples/mcp-hitl-tour/`](../examples/mcp-hitl-tour/) — MCP-first HITL gates, fan-out/join, and `wait_for_human` decide
- [`tests/fixtures/pipelines/hitl-four-kinds-proving.pipeline.yaml`](../tests/fixtures/pipelines/hitl-four-kinds-proving.pipeline.yaml)
