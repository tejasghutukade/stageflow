import type { OwnerScope } from "../owner/ownerScope.js";
import { Effect, Queue, Stream } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type {
  RunDetail,
  RunStore,
  RunSummary,
  StageSnapshot,
} from "../runstore/port.js";
import { getRunChangeBusFromWrappedStore } from "../runtime/runChangeBus.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";

type WaitingSummarySource = Pick<
  RunSummary,
  | "run_id"
  | "waiting_stage_id"
  | "waiting_stage_ids"
  | "waiting_kind"
  | "waiting_summary"
  | "waiting_prompt_id"
  | "waiting_artifacts"
  | "waiting_questions"
>;

export function projectWaitingGate(opts: {
  runId: string;
  stageId: string;
  stage: StageSnapshot;
  summary: WaitingSummarySource;
  activeFeedbackLoop?: RunDetail["active_feedback_loop"];
}): Record<string, unknown> {
  const { runId, stageId, stage, summary, activeFeedbackLoop } = opts;
  const prompt = stage.pending_prompt;
  const item: Record<string, unknown> = {
    runId,
    stageId,
  };
  if (prompt !== undefined) {
    item.waiting_kind = prompt.kind;
    item.waiting_prompt_id = prompt.id;
    item.pending_prompt = prompt;
    if (prompt.kind === "multi_question") {
      item.waiting_questions = prompt.questions.map((q) => q.message);
    } else {
      item.waiting_summary = prompt.message;
    }
    if (prompt.kind === "artifact_backed") {
      item.waiting_artifacts = prompt.artifacts;
    }
  } else if (stageId === summary.waiting_stage_id) {
    if (summary.waiting_kind !== undefined) {
      item.waiting_kind = summary.waiting_kind;
    }
    if (summary.waiting_summary !== undefined) {
      item.waiting_summary = summary.waiting_summary;
    }
    if (summary.waiting_prompt_id !== undefined) {
      item.waiting_prompt_id = summary.waiting_prompt_id;
    }
    if (summary.waiting_artifacts !== undefined) {
      item.waiting_artifacts = summary.waiting_artifacts;
    }
    if (summary.waiting_questions !== undefined) {
      item.waiting_questions = summary.waiting_questions;
    }
  }
  if (
    (item.waiting_kind === "feedback_loop_decision" ||
      activeFeedbackLoop?.state === "waiting_for_human") &&
    activeFeedbackLoop !== undefined
  ) {
    item.feedback_loop_id = activeFeedbackLoop.loop_id;
    if (activeFeedbackLoop.deferred_send_back?.target !== undefined) {
      item.deferred_target = activeFeedbackLoop.deferred_send_back.target;
    }
    if (item.waiting_kind === undefined) {
      item.waiting_kind = "feedback_loop_decision";
    }
    if (item.waiting_summary === undefined) {
      item.waiting_summary =
        "Feedback loop limit reached — extend, continue, or abandon";
    }
  }
  return item;
}

function projectGatesForRun(
  detail: RunDetail,
  summary: WaitingSummarySource,
): Array<Record<string, unknown>> {
  const stageIds =
    summary.waiting_stage_ids ??
    (summary.waiting_stage_id !== undefined ? [summary.waiting_stage_id] : []);
  const items: Array<Record<string, unknown>> = [];
  for (const stageId of stageIds) {
    const stage = detail.stages.find((s) => s.stage_id === stageId);
    if (!stage || stage.status !== "waiting_for_input") continue;
    items.push(
      projectWaitingGate({
        runId: summary.run_id,
        stageId,
        stage,
        summary,
        activeFeedbackLoop: detail.active_feedback_loop,
      }),
    );
  }
  return items;
}

export async function projectWaitingGates(
  store: RunStore,
  opts?: { runId?: string; projectRoot?: string; owner?: OwnerScope },
): Promise<Array<Record<string, unknown>>> {
  if (opts?.runId !== undefined) {
    const runId = opts.runId;
    let detail;
    try {
      detail = await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          return yield* runStore.readRun(runId);
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
    } catch {
      return [];
    }
    return projectGatesForRun(detail, detail);
  }

  const summaries = await store.listRuns(opts?.owner !== undefined ? { owner: opts.owner } : undefined);
  const waiting = summaries.filter(
    (r) =>
      (opts?.projectRoot === undefined || r.project_root === opts.projectRoot) &&
      ((r.waiting_stage_ids !== undefined && r.waiting_stage_ids.length > 0) ||
        r.waiting_stage_id !== undefined),
  );

  const perRun = await Promise.all(
    waiting.map(async (summary) => {
      let detail;
      try {
        detail = await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            return yield* runStore.readRun(summary.run_id);
          }).pipe(Effect.provide(runStoreFromInstance(store))),
        );
      } catch {
        return [] as Array<Record<string, unknown>>;
      }
      return projectGatesForRun(detail, summary);
    }),
  );
  return perRun.flat();
}

export function waitingGatesStream(
  store: RunStore,
  runId: string,
): Stream.Stream<Array<Record<string, unknown>>> {
  const project = Effect.promise(() => projectWaitingGates(store, { runId }));
  const bus = getRunChangeBusFromWrappedStore(store);
  const changes: Stream.Stream<void> =
    bus === undefined
      ? Stream.empty
      : Stream.callback<void>(
          (queue) =>
            Effect.acquireRelease(
              Effect.sync(() =>
                bus.on((event) => {
                  if (event.runId === runId && event.kind === "waiting") {
                    Queue.offerUnsafe(queue, undefined);
                  }
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            ),
          { bufferSize: 1, strategy: "sliding" },
        );
  return Stream.make<void[]>(undefined).pipe(
    Stream.concat(changes),
    Stream.mapEffect(() => project),
  );
}
