import type { StageLogLine } from "../../agent/activity.js";
import type { StoredRunEvent } from "../events.js";
import type { Difference } from "./compare.js";

export type CurrentStageEvent = {
  stageId: string;
  attempt?: number;
  event: StageLogLine;
};

export type ShadowHistories = {
  currentEvents: readonly CurrentStageEvent[];
  nextEvents: readonly StoredRunEvent[];
  diffs: readonly Difference[];
};

const SEND_BACK_PAST_MAX = "send_back_past_max_replays";
const REPLAYED_STAGE_RETRIED = "replayed_stage_retried";
const PARKED_LOOP_ABANDONED = "parked_loop_abandoned";
const REPLAY_NEW_CLONE_COHORT = "replay_new_clone_cohort";

function sendBackPastMax(history: ShadowHistories): string[] {
  const rejected = new Set<string>();
  for (const { event } of history.nextEvents) {
    if (event.type === "AttemptRejectedAfterSuccess") rejected.add(event.stageInstanceId);
  }
  if (rejected.size === 0) return [];
  const fields: string[] = [];
  for (const id of rejected) {
    const final = history.diffs.find((diff) => diff.field === `stages.${id}.final`);
    if (final?.current !== "succeeded" || final.next !== "failed") continue;
    fields.push(`stages.${id}.final`, `stages.${id}.envelope`);
  }
  const status = history.diffs.find((diff) => diff.field === "status");
  if (status?.current === "succeeded" && status.next === "failed") fields.push("status");
  return fields;
}

function replayedStageRetried(history: ShadowHistories): string[] {
  const retried = history.nextEvents.some(({ event }) => event.type === "RetryRequested");
  if (!retried) return [];
  const fields: string[] = [];
  for (const { event } of history.nextEvents) {
    if (event.type === "LoopSendBackAccepted") fields.push(`stages.${event.sourceId}.attempts`);
  }
  return fields;
}

function parkedLoopAbandoned(history: ShadowHistories): string[] {
  const abandoned = history.currentEvents.some(
    (entry) => entry.event.event === "feedback_loop_decided" && entry.event.decision === "abandon",
  );
  if (!abandoned) return [];
  const fields: string[] = [];
  for (const { event } of history.nextEvents) {
    if (event.type === "StageSkipped") fields.push(`stages.${event.stageInstanceId}.final`);
  }
  return fields;
}

function replayNewCloneCohort(history: ShadowHistories): string[] {
  const accepted = history.nextEvents.some(({ event }) => event.type === "LoopSendBackAccepted");
  if (!accepted) return [];
  const mints = history.nextEvents.filter(({ event }) => event.type === "InstancesMinted");
  if (mints.length < 2) return [];
  const earlier = new Set<string>();
  for (const minted of mints.slice(0, -1)) {
    if (minted.event.type !== "InstancesMinted") continue;
    for (const id of minted.event.instanceIds) earlier.add(id);
  }
  const fields: string[] = [];
  for (const id of earlier) {
    const final = history.diffs.find((diff) => diff.field === `stages.${id}.final`);
    if (final?.current !== "skipped" || final.next !== "succeeded") continue;
    fields.push(`stages.${id}.final`);
    if (history.diffs.some((diff) => diff.field === `stages.${id}.envelope`)) {
      fields.push(`stages.${id}.envelope`);
    }
  }
  return fields;
}

const MATCHERS: Array<{ id: string; fields: (history: ShadowHistories) => string[] }> = [
  { id: SEND_BACK_PAST_MAX, fields: sendBackPastMax },
  { id: REPLAYED_STAGE_RETRIED, fields: replayedStageRetried },
  { id: PARKED_LOOP_ABANDONED, fields: parkedLoopAbandoned },
  { id: REPLAY_NEW_CLONE_COHORT, fields: replayNewCloneCohort },
];

/**
 * When every difference is one of the intentional #161 / #162 cases, the matcher ids.
 * A difference the matchers do not name keeps the run a disagreement.
 */
export function knownMatchers(history: ShadowHistories): string[] | undefined {
  if (history.diffs.length === 0) return undefined;
  const explained = new Map<string, string>();
  for (const matcher of MATCHERS) {
    for (const field of matcher.fields(history)) {
      if (!explained.has(field)) explained.set(field, matcher.id);
    }
  }
  const ids = new Set<string>();
  for (const diff of history.diffs) {
    const id = explained.get(diff.field);
    if (id === undefined) return undefined;
    ids.add(id);
  }
  return [...ids].sort();
}
