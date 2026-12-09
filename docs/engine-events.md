# Run events

> **The new engine is not used yet.** These types and the store exist so the event-sourced engine can be built on a reviewed schema. No run writes to them today, and nothing in the console, CLI, MCP or run JSON reads them.

The next engine keeps no run state in process memory. A run is an append-only log of events, and a pure function (`decide`) reads the pipeline and the events and returns what happens next. This page covers the events and the store that holds them. Code: `src/engine/events.ts`, `src/engine/eventStore.ts`, `src/engine/memoryRunEventStore.ts`, `src/runstore/sqlite/runEventStore.ts`.

## Envelope

```ts
type StoredRunEvent = {
  runId: string;
  seq: number;   // 1, 2, 3 … per run, no gaps
  at: string;    // ISO-8601 UTC, supplied by the caller; the store never reads the clock
  v: 1;          // RUN_EVENT_VERSION
  event: RunEvent;
};
type NewRunEvent = { at: string; event: RunEvent };
```

Only version 1 exists; there is no upcasting.

## Events

`stageInstanceId` is the existing instance id: a stage definition id, or a clone instance id minted by `src/runstore/stageInstanceId.ts`. Attempts start at 1.

| Type | Payload | Notes |
|------|---------|-------|
| `RunStarted` | `pipelineId`, `revision` (string or `null`), `dag` | Always `seq` 1. `revision` is the catalog revision hash; `null` for inline pipelines |
| `StageScheduled` | `stageInstanceId`, `attempt` | A decision asked for the stage |
| `AttemptStarted` | `stageInstanceId`, `attempt` | Execution began |
| `AttemptSucceeded` | `stageInstanceId`, `attempt`, `envelope` | The emitted stage envelope |
| `AttemptFailed` | `stageInstanceId`, `attempt`, `reason`, `code?` | `reason` is a message for people: never a secret, never a provider response body |
| `StageSkipped` | `stageInstanceId`, `reason`, `causeStageInstanceId?` | `route_not_taken`, `join_stalled`, `upstream_failed` or `operator`. `route_not_taken` is a child whose `if` missed or that a function route did not select, and the stages downstream of it; `causeStageInstanceId` is the parent that routed (or, for a descendant, the skipped stage above it). For `upstream_failed`, `causeStageInstanceId` is the failed stage the skip cascade started from, so a retry of that stage can re-open exactly the stages it caused to be skipped |
| `VerifyFailed` | `stageInstanceId`, `attempt`, `reason`, `failedChecks?` | A success envelope whose after-phase `verify` failed. `failedChecks` is the evidence a repair attempt carries when `include_failed_checks` is set. The field is optional, so logs written before it existed still parse |
| `RetryRequested` | `stageInstanceId`, `requestedBy` | `operator` or `api`. A fresh attempt of a failed stage. Stages skipped because of that failure go back to pending |
| `RecoveryDecided` | `stageInstanceId`, `action`, `guidance?` | `action` is `retry` or `stop`. The operator's decision for a stage in `recovery_pending`. `guidance` is carried into the next attempt |
| `ResumeRequested` | `stageInstanceId`, `attempt` | Continue that timed-out attempt on the same session. No new attempt |
| `StageAbandoned` | `stageInstanceId` | The operator gave up on a running stage. The stage fails with `process_interrupted: operator abandoned stage` |
| `RunReopened` | `reason` | `retry`, `recover` or `resume`. The only event that may follow `RunFinished` with status `failed`, and only together with that reason's action |
| `GateOpened` | `stageInstanceId`, `attempt`, `gateId`, `kind`, `prompt?` | `kind` is a stage gate kind (see [HITL](hitl.md)). `prompt` is what `ask_operator` sent (kind, message, artifacts, sub-questions). It is opaque to the engine. The field is optional, so logs written before it existed still parse. `RUN_EVENT_VERSION` stays 1 |
| `GateAnswered` | `gateId`, `answer` | The operator's answer |
| `LoopSendBackAccepted` | `sourceId`, `targetId`, `pass` | A feedback-loop send-back |
| `LoopContinued` | `sourceId` | Releases stages held after a loop |
| `InstancesMinted` | `emitterId`, `catalogChildId`, `instanceIds` | Clone ids, so the DAG can be rebuilt without memory |
| `FunctionRouteSelected` | `stageInstanceId`, `attempt?`, `nextStageIds` | A durable function-route choice for the stage's succeeded attempt. `decide` uses the selection for the stage's latest succeeded attempt, so a retry selects again. `attempt` is optional and always written by new code; a selection without one counts for the current attempt. `RUN_EVENT_VERSION` stays 1 |
| `SchedulingHalted` | `stageInstanceId`, `code`, `reason` | No new scheduling for the rest of the run; running attempts finish. `code` is `ROUTE_IF_FIELD_MISSING` (an `if` field is missing from a succeeded stage's payload; `stageInstanceId` is that stage) or `FUNCTION_ROUTE_FAILED` (the routing function errored or gave an invalid answer). `reason` is the current engine's text: `stage "<id>": route if field missing from payload`, or `routing failed for stage "<id>": <detail>` |
| `TimerFired` | `timerId` | |
| `RunCancelled` | `reason?` | |
| `RunFinished` | `status` | `succeeded`, `failed` or `cancelled`. Last, unless the status is `failed` and a later append reopens the run |

Each type has a zod schema (`runEventSchema`); `RunEvent` is the inferred union.

## Store

`RunEventStore` has three async methods, all scoped by owner:

- `append(owner, runId, expectedLastSeq, events)`: all events or none. `expectedLastSeq` is `0` for an empty log.
- `read(owner, runId, { afterSeq?, limit? })`: ascending by `seq`; `afterSeq` is exclusive.
- `lastSeq(owner, runId)`: `0` for an empty log.

Rules every implementation keeps:

- Every event is validated with its schema; an invalid one fails the whole batch (`EVENT_INVALID`, nothing written). So do an empty batch and a timestamp that is not ISO-8601 UTC.
- A stale `expectedLastSeq` is `EVENT_SEQ_CONFLICT`. Of two appends with the same `expectedLastSeq`, exactly one succeeds.
- The first event of a run is `RunStarted`; `RunStarted` anywhere else is `EVENT_INVALID`.
- Nothing after `RunFinished` with status `succeeded` or `cancelled`: `EVENT_RUN_FINISHED`. After `failed`, the only legal next append is `RunReopened` followed, in that same append, by the action for its reason: `RetryRequested` for `retry`, `RecoveryDecided` for `recover`, `ResumeRequested` for `resume`. A `RunReopened` anywhere else is `EVENT_INVALID`. A `RunReopened` without its action in the same append is `EVENT_RUN_FINISHED`.
- The run must exist and belong to the owner, for reads and appends: otherwise `EVENT_RUN_NOT_FOUND`.
- Errors carry the code and the run id, never payload content.

The SQLite implementation stores events in the `run_events` table (migration 035) and appends in one `BEGIN IMMEDIATE` transaction; the primary key `(run_id, seq)` backs the check. Deleting a run deletes its events. `MemoryRunEventStore` keeps its data on the instance, for tests. Both run the same conformance suite (`tests/helpers/runEventStoreConformance.ts`).

`src/engine/` imports only types from `src/runtime/` (plus `dagTraversal.ts`, `cloneSchedule.ts` and `functionRouteSelection.ts`); join and readiness rules live in `src/config/joinReadiness.ts`, shared with the scheduler, and no `fs`, `child_process` or SQLite.

## decide and the engine loop

Code: `src/engine/decide.ts`, `support.ts`, `engineLoop.ts`, `operatorActions.ts`, `errors.ts`. Still not wired to real runs: nothing reads `SF_ENGINE`, and no real stage executor exists yet.

`decide(pipeline, events)` is pure. `pipeline` is `{ dag }` (a `RunPipelineDagSnapshot`); `events` is the stored log. It folds the log into a state per stage instance (`pending`, `scheduled`, `running`, `waiting`, `recovery_pending`, `succeeded`, `failed`, `skipped`) and returns commands ordered by `stageIndex`, then `stageInstanceId`:

| Command | Meaning |
|---------|---------|
| `ScheduleStage { stageInstanceId, attempt, carry? }` | The stage is ready, or a retry, repair or recovery decision asked for the next attempt. `carry` holds `failedChecks` and `guidance` for that attempt. Every ready stage is returned; there is no concurrency limit here. It comes back again until a `StageScheduled` event exists |
| `SkipStage { stageInstanceId, reason, causeStageInstanceId? }` | `join_stalled` when every parent of a join is skipped, `upstream_failed` when a predecessor failed and the edge does not accept it, or `route_not_taken` when a single-parent child's `if` missed or a function route did not select it (its single-parent dependents follow with the same reason). `causeStageInstanceId` is set for `upstream_failed` and `route_not_taken` |
| `SelectRoute { stageInstanceId, attempt }` | The stage has a routing function, `AttemptSucceeded` for that attempt and no `FunctionRouteSelected` for it. Until the selection exists its children are not eligible. It comes back until the selection is in the log, so the loop calls the port once per command and does not call it again while a call is in flight. Not returned after `SchedulingHalted` |
| `HaltScheduling { stageInstanceId, code, reason }` | A succeeded stage has a child whose `if` field is missing from its payload (`ROUTE_IF_FIELD_MISSING`). The loop appends `SchedulingHalted`. The same pass starts none of that stage's children. A function-route failure is not a command: the loop appends `SchedulingHalted` itself when `RouteFunctionPort.select` errors or throws |
| `ResumeAttempt { stageInstanceId, attempt, mode, answers }` | `mode: "answers"` when every gate opened in that attempt since its last resume has an answer (`answers` is in the order the gates were opened). `mode: "continue"` when `ResumeRequested` continues a timed-out attempt; `answers` is empty. Several stages can be resumed in one result |
| `FinishRun { status }` | Nothing is running, nothing is waiting, nothing is `recovery_pending` and nothing can start. Returned alone. A later `RunReopened` clears the finished flag so `decide` runs again |

A stage is `waiting` while its current attempt has at least one `GateOpened` without a matching `GateAnswered`. It returns `[]` while stages are running, and while the only non-terminal stages are `waiting` or `recovery_pending`. A run in that state does not finish. Other stages keep being scheduled. `answerGate` (below) appends the answer; it does not run the loop. The next `decide` emits `ResumeAttempt` with `mode: "answers"`.

A `verify_failed` outcome appends `VerifyFailed` and does not by itself fail the attempt. `decide` then reads the stage's `recovery` policy on the DAG snapshot. `repair` with attempts still under `max_attempts` schedules the next attempt, and sets `carry.failedChecks` when `include_failed_checks` is set. `repair` with no attempts left, or a verify failure with no policy, leaves the stage `failed`. `manual` leaves it `recovery_pending` and emits nothing for it until `RecoveryDecided`. `retry` schedules the next attempt with `carry.guidance` (and `failedChecks` when `include_failed_checks` is set). `stop` leaves the stage `failed` for the rest of the run, so a later `RetryRequested` does not reopen it. The engine does not sleep and does not re-check `retry_safety`; a timed-out attempt is an `AttemptFailed` whose `code` is `STAGE_TIMEOUT` or whose `reason` starts with `stage timed out after `.

`RetryRequested` on a failed stage schedules attempt + 1 even if another failure is halting the run, and puts back to pending every stage skipped with that stage as `causeStageInstanceId`. A `join_stalled` skip records that same `causeStageInstanceId` only when every parent was skipped for one stage. Stages skipped for another reason stay skipped. `ResumeRequested` continues that same attempt (`mode: "continue"`). A failed attempt must be a timeout. A `running` attempt has not finished, which is an interrupted stage, and resumes the same way. A timeout has already skipped downstream, so resume puts those caused skips back to pending and the rest of the pipeline can run. `StageAbandoned` fails a running stage. A later `AttemptSucceeded`, `AttemptFailed`, or `VerifyFailed` does not clear it. Waiting stages are never retried or abandoned.

**Conditional routes and function routes.** An `if` on a `route` entry is pure on the parent's output payload, so `decide` evaluates it (`evaluateRouteIf` through `classifyInboundAfterSuccess` and `isEagerSingleParentIfSkip`) only after the parent *succeeded*; a failed parent never evaluates it. A miss on a child that has that one parent is `SkipStage` `route_not_taken`; a join reads the same verdicts through `joinAllowsRun` and `pickStalledJoinSkips`, so one parent firing and another missing runs or stalls it as the current engine does. Two `if`s that both match on different targets both fire. A missing field is `HaltScheduling` `ROUTE_IF_FIELD_MISSING`: the skips found before the stage's offending child stay, the run records `SchedulingHalted`, nothing new is scheduled (the stage's other children included), and the run finishes `failed` once running attempts end. Pending stages stay `not_started`, as in the current engine. After `SchedulingHalted`, `decide` returns no `ScheduleStage`, `SelectRoute`, `HaltScheduling` or route skip; join and failure skips follow the existing rules. Validation stops a missing field for real agents, but a scripted envelope can still send one.

A function route is I/O, so the loop does it and its answer is an event. `decide` returns `SelectRoute` once a stage with a routing function has succeeded; the loop calls `RouteFunctionPort.select` with the envelope and the eligible children (`eligibleRouteChildren`: the children whose `on` accepts success and whose `if` fires), and appends `FunctionRouteSelected` with the attempt. A child that is not selected is skipped `route_not_taken` with its dependents, by the same cascade as a skipped parent. The port is a Promise interface beside `StageExecutorPort`:

```ts
interface RouteFunctionPort {
  select(input: {
    runId: string; stageInstanceId: string; attempt: number; envelope: StageEnvelope;
    children: Array<{ id: string; name: string; description?: string }>;
    signal: AbortSignal;
  }): Promise<{ status: "selected"; nextStageIds: string[] } | { status: "error"; code?: string; message?: string }>;
}
```

The answer is judged by the port's adapter (`judgeFunctionRoute`: shape, unknown ids, duplicates), not by `decide`; the fake port in tests returns already-judged results. `select` may be called again for the same `(runId, stageInstanceId, attempt)` after a restart that stopped between `AttemptSucceeded` and `FunctionRouteSelected`, so it must tolerate a repeat; once the selection is in the log it is never called. An `error` answer or a throw is `SchedulingHalted` `FUNCTION_ROUTE_FAILED`. `runEngine({ routes })` takes the port; a pipeline with a routing function and no `routes` throws `EngineError("ENGINE_ROUTE_PORT_MISSING")` before appending anything. The real adapter over the function service is #166. A function route on a clone emitter stays refused under `clone` (#162). The pure helpers (`eligibleRouteChildren`, `functionSelectionReleases`, `routingFailureText`, `judgeFunctionRoute`) live in `src/runtime/functionRouteSelection.ts`, which `src/runtime/functionRoute.ts` re-exports.

The join rules are Core's own helpers (`joinAllowsRun`, `pickStalledJoinSkips`), so a join runs once every parent is terminal, none failed and at least one succeeded. A waiting parent is not terminal, so the join does not run yet. A failed stage stops new scheduling unless a live stage lists `failed` in `on` (matched on the instance id). Running stages finish. Every pending stage whose edge rejects that failure is skipped with `upstream_failed`; `causeStageInstanceId` is the failed stage the walk started from. A multi-parent join is not skipped in that walk: once every parent is skipped it is skipped later as `join_stalled`. Stages that are not downstream of the failure stay unstarted. Either way a failed parent keeps its join from running, and the run ends `failed`. A cancelled run finishes `cancelled` once its attempts have ended. A parked attempt is not resumed.

`runEngine(...)` is the loop: it reads the log, calls `decide`, applies the commands and records each attempt's outcome. It applies `maxActiveStages`, appends with `expectedLastSeq` and retries on `EVENT_SEQ_CONFLICT`. An empty log gets `RunStarted`; a non-empty log is continued from its events, so there is no other resume state. An attempt that started but never recorded an outcome is run again with the same attempt number, so a `StageExecutorPort` must tolerate that repeat. `resumeAttempt` has the same duty for a parked attempt: the same answers produce the same outcome. An executor that throws is recorded as `AttemptFailed` with `code: "EXECUTOR_ERROR"`.

A `waiting` outcome appends one `GateOpened` per gate, including `prompt`, and the attempt holds nothing. When nothing is in flight and the only non-terminal stages are `waiting`, `runEngine` returns `{ status: "waiting" }` and appends nothing further — no `RunFinished`. `ResumeAttempt` calls `resumeAttempt` and handles that outcome the same way, including another `waiting`. `skipGates: true` (default false) turns a `waiting` outcome into `AttemptFailed` with reason `skip-gates: stage requested wait` and opens no gate. Aborting the signal appends `RunCancelled`, aborts running attempts, waits for them and appends `RunFinished`. A run that is only waiting is cancelled the same way, and the parked attempt is not resumed. Run at most one `runEngine` per run at a time.

`answerGate({ store, owner, runId, gateId, answer, at })` checks the log and appends `GateAnswered` with `expectedLastSeq`. It retries once on `EVENT_SEQ_CONFLICT` after re-checking. It throws `EngineError("ENGINE_GATE_NOT_FOUND")`, `EngineError("ENGINE_GATE_ALREADY_ANSWERED")` or `EngineError("ENGINE_RUN_FINISHED")`. It does not start `runEngine`. The caller does. `openGates(events)` lists the gates that are still open, in the order they were opened. Answer shape (for example a confirm's `decision`) stays in the console, MCP and CLI.

`retryStage`, `resumeStage`, `abandonStage` and `decideRecovery` in `src/engine/operatorActions.ts` follow the same pattern: fold the log, reject an ineligible stage, append with `expectedLastSeq`, and retry once on `EVENT_SEQ_CONFLICT`. When the run has finished `failed`, the append is `RunReopened` plus the action. They throw `ENGINE_STAGE_NOT_RETRYABLE`, `ENGINE_STAGE_NOT_RESUMABLE`, `ENGINE_STAGE_NOT_ABANDONABLE`, `ENGINE_RECOVERY_NOT_PENDING` or `ENGINE_RUN_FINISHED`. They do not start `runEngine`. A `verify_failed` outcome makes `runEngine` return `{ status: "recovery_pending" }` when the stage is waiting for `decideRecovery`, with no `RunFinished`.

Supported so far: stages joined by `needs` edges, including plain `route:` lists, conditional routes (`if`), function routes, parallel fan-out and fan-in, operator gates of every kind, and after-phase `verify` / `on_verify_fail` (`repair` and `manual`). `unsupportedEngineFeatures(pipeline)` lists what is not: `feedback_loop`, `fork` and `clone`. `runEngine` throws `EngineError("ENGINE_UNSUPPORTED_FEATURE")` with that list before it appends anything. `free_text` is only the permission to ask; every fixture stage declares it, and it is not a separate feature. `browser-human-login` and `browser-login-check` stay out of the dual-engine comparison because the current engine refuses to start them with the sample task. `function-verify` does not load there: its `score` function declares a `report` capability the stage does not grant. Both are tracked in #200. `on: [failed]` is skip-cascade and acceptance policy, not a feature: `route-on-failed` and `diamond-fan-in-accepted` agree. Repair and manual recovery are compared on `verify-repair` and `verify-manual`. A `verify_failed` script leaves the `verify-ok` artifact unwritten, so the current engine's after-phase artifact check fails; the next scripted attempt writes it. The new engine records the scripted `verify_failed` outcome. The real executor that runs after-phase checks is still #166. Until then, `home-path-absolute-verify`, `home-path-checkout-env`, and `home-path-other-absolute` are listed divergences: their command checks fail on the current engine and the scripted executor records success.

**The halt rule.** An unaccepted failure stops new launches from the moment it is recorded. Attempts already running finish. A stage that became ready and was launched before the failure was recorded runs normally. Nothing is launched after, except the stage a `RetryRequested` just reopened. The old engine sets `schedulingHalted` when it records the failure; `decide` returns no ordinary `ScheduleStage` once a failed instance exists without acceptance. Shadow mode (#166) compares real runs, in which both engines see the same completion order.

## Dual-engine harness

The old engine is the spec. `tests/engine.dualEngine.test.ts` runs every file in `tests/fixtures/pipelines/` (except names containing `illegal`) on both engines with the same scripted stage results, and compares what happened. Code: `tests/dualEngine/` (`script.ts`, `scenarios.ts`, `runners.ts`, `compare.ts`, `divergences.json`).

**Completion order.** A `ScriptedAttempt` may carry `delayMs`, how long the attempt takes to settle on both engines. A scenario where a failure races a running sibling, or that sibling's child, sets it explicitly, with gaps of 300 ms (the floor is 150 ms; the old engine's tick is 25 ms; no fake timers). Each such stage gets "<stage> fails first" (the failure settles at once, siblings 300 ms later, their children never start) and "<stage> fails last" (siblings settle at once, the failure 600 ms later, their children start and succeed first). A timing-dependent difference is made deterministic this way, never exempted.

**Add a scenario.** A script is `Record<stageId, ScriptedAttempt[]>`. One entry per attempt: `succeeded` with an envelope, `failed` with a reason (and optional `code`, plus `then` for a same-attempt resume), `verify_failed` with an envelope, reason and optional `failedChecks`, `hold` (stays running until abandon), or `waiting` with `gates` (`gateId`, `kind`), `answers` and `then` (the next attempt step, which may wait again). A stage with no entry succeeds with `okEnvelope(id)`. Every fixture gets "all succeed", each stage failing once, and one that keeps a distinct payload per stage. Fixture-specific scenarios go in `FIXTURE_SCENARIOS` in `scenarios.ts`, keyed by fixture name, and may list `steps` (`retry`, `resume`, `abandon`, `recover`) that call the operator action on both engines after, or during, the run. A fixture starts running on both engines as soon as `unsupportedEngineFeatures` stops listing its features. The harness answers gates on both engines as soon as they open, in open order. The current engine maps `waiting` onto the fake agent's `wait_then_emit`.

**Routes in the harness.** Every fixture with an `if` edge gets, per gated stage, scenarios that send a payload making every `if` fire, every `if` miss, and each `if` fire alone (the payload is found with the real `evaluateRouteIf`), and for joins every combination across the gated parents. A fixture with a routing function gets one scenario per child, every child, none, a port error and two answers the judge rejects (`tests/dualEngine/routeScenarios.ts`). A `Scenario` may carry `routes`, `Record<stageInstanceId, ScriptedRoute[]>` with one entry per call: `selected`, `error`, or `answer` (the raw value the function returns, judged by `judgeFunctionRoute` on both engines). A stage without an entry selects every eligible child. On the current engine `routes` feeds the `functionRouteInvoker` option of `runPipelineDag`; on the new engine it is the `RouteFunctionPort`. A scenario with `dropOutputSchemas` runs the current engine's stages without `payload_schema`, because its output validation would fail the stage before the payload reaches routing; that is how the missing-field halt is compared. A fixture with an `if` edge gives every stage that has one a payload that satisfies it, so a stage that is not under test passes validation. `tests/fixtures/functions/pick.function.yaml` is the routing function `function-route` names; its answer never runs, the harness replaces it.

**What is compared.** Both runs are normalised to `NormalisedRun`: run status; per stage `final` (`succeeded`, `failed`, `skipped`, `not_started`), attempt count and envelope payload; `gates`, the count of each kind opened per stage; `haltReason`, the text of a scheduling halt (a missing `if` field or a failed function route; the current engine's run reason when it is one of those), and `happensBefore`, the DAG edges a to b where both ran and a finished before b was scheduled, compared as a set. The current engine records a skip without a reason, so skip reasons are checked on the new engine's log in `tests/engine.routes.decide.test.ts` and `tests/engine.routes.loop.test.ts`, not compared across engines. Interleavings of parallel stages are never compared. Artifacts are not compared yet. The current engine runs in `inprocess` mode against a temp SQLite store and is read from `stage_executions` and the stage snapshots; the new engine's log is folded with `foldRunState`.

**Read the report.** The test prints one line per fixture and writes `test-results/dual-engine.json` (gitignored): a row per fixture and scenario with `agree`, `diverge(listed)`, `diverge` (a failure) or `unsupported(...)`. A fixture the current engine refuses to start with the sample task is also `unsupported`.

**Divergences.** `divergences.json` maps `<fixture>/<scenario>` to `{ "fields": [...], "reason": "...", "issue": N }`. The entry passes only when exactly those fields differ (`stages.x.final`, `stages.x.attempts`, `stages.x.envelope`, `status`, `happensBefore`, `gates`, `haltReason`). `allowAgree: true` also passes when the runs match, for a difference the current engine only shows when it schedules the join before it records the failure. If the scenario now agrees and `allowAgree` is not set, the test fails with "stale divergence, remove it"; an entry for a scenario that does not exist fails too. Each entry cites the issue that will fix the new engine, and that fix removes the entry. The new engine is changed to match the old one, never the reverse.

## Not an event

Stage activity lines (what the console shows as stage events) stay in `stage_events`. That table is separate and unchanged.
