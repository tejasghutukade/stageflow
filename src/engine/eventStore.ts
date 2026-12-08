import type { OwnerScope } from "../owner/ownerScope.js";
import { isIsoUtc, runEventSchema, type NewRunEvent, type RunEvent, type StoredRunEvent } from "./events.js";
import { defineErrorTag } from "../effect/errorTag.js";

export type RunEventStoreErrorCode =
  | "EVENT_SEQ_CONFLICT"
  | "EVENT_INVALID"
  | "EVENT_RUN_NOT_FOUND"
  | "EVENT_RUN_FINISHED"
  | "EVENT_STORAGE_FAILED";

export class RunEventStoreError extends Error {
  declare readonly _tag: "RunEventStoreError";
  constructor(
    readonly code: RunEventStoreErrorCode,
    readonly runId?: string,
  ) {
    super(runId === undefined ? code : `${code}: run ${runId}`);
    this.name = "RunEventStoreError";
  }
}

defineErrorTag(RunEventStoreError, "RunEventStoreError");

export interface RunEventStore {
  /** Atomic: all events or none. Throws EVENT_SEQ_CONFLICT if the run's last seq isn't expectedLastSeq (0 for an empty log). */
  append(
    owner: OwnerScope,
    runId: string,
    expectedLastSeq: number,
    events: NewRunEvent[],
  ): Promise<{ lastSeq: number }>;
  /** Ascending by seq. afterSeq is exclusive. */
  read(
    owner: OwnerScope,
    runId: string,
    options?: { afterSeq?: number; limit?: number },
  ): Promise<StoredRunEvent[]>;
  lastSeq(owner: OwnerScope, runId: string): Promise<number>;
}

/** Validate a batch without touching storage; returns the parsed events. */
export function validateNewEvents(runId: string, events: NewRunEvent[]): NewRunEvent[] {
  if (events.length === 0) throw new RunEventStoreError("EVENT_INVALID", runId);
  return events.map((entry) => {
    if (typeof entry?.at !== "string" || !isIsoUtc(entry.at)) {
      throw new RunEventStoreError("EVENT_INVALID", runId);
    }
    const parsed = runEventSchema.safeParse(entry.event);
    if (!parsed.success) throw new RunEventStoreError("EVENT_INVALID", runId);
    return { at: entry.at, event: parsed.data };
  });
}

const REOPEN_ACTION = {
  retry: "RetryRequested",
  recover: "RecoveryDecided",
  resume: "ResumeRequested",
} as const;

/**
 * Shared append rules, checked in order: seq conflict, then log shape.
 * `lastEvent` is the run's newest stored event, if any.
 *
 * After `RunFinished` with status `failed`, the only legal continuation is
 * `RunReopened` followed, in the same append, by that reason's action
 * (`RetryRequested`, `RecoveryDecided`, or `ResumeRequested`). After
 * `succeeded` or `cancelled`, nothing further is accepted.
 */
export function checkAppendRules(input: {
  runId: string;
  lastSeq: number;
  lastEvent: RunEvent | undefined;
  expectedLastSeq: number;
  events: NewRunEvent[];
}): void {
  const { runId, lastSeq, lastEvent, expectedLastSeq, events } = input;
  if (!Number.isInteger(expectedLastSeq) || expectedLastSeq < 0) {
    throw new RunEventStoreError("EVENT_INVALID", runId);
  }
  if (lastSeq !== expectedLastSeq) throw new RunEventStoreError("EVENT_SEQ_CONFLICT", runId);

  let blocked: "succeeded" | "failed" | "cancelled" | undefined =
    lastEvent?.type === "RunFinished" ? lastEvent.status : undefined;
  let pendingAction: RunEvent["type"] | undefined;

  events.forEach((entry, index) => {
    const isFirstOfRun = lastSeq === 0 && index === 0;
    const type = entry.event.type;
    if (isFirstOfRun && type !== "RunStarted") throw new RunEventStoreError("EVENT_INVALID", runId);
    if (!isFirstOfRun && type === "RunStarted") throw new RunEventStoreError("EVENT_INVALID", runId);

    if (pendingAction !== undefined) {
      if (type !== pendingAction) throw new RunEventStoreError("EVENT_RUN_FINISHED", runId);
      pendingAction = undefined;
      blocked = undefined;
      return;
    }

    if (blocked === "succeeded" || blocked === "cancelled") {
      throw new RunEventStoreError("EVENT_RUN_FINISHED", runId);
    }
    if (blocked === "failed") {
      if (type !== "RunReopened") throw new RunEventStoreError("EVENT_RUN_FINISHED", runId);
      pendingAction = REOPEN_ACTION[entry.event.reason];
      return;
    }

    if (type === "RunReopened") throw new RunEventStoreError("EVENT_INVALID", runId);
    if (type === "RunFinished") blocked = entry.event.status;
  });

  if (pendingAction !== undefined) throw new RunEventStoreError("EVENT_RUN_FINISHED", runId);
}

export function normalizeReadOptions(options?: { afterSeq?: number; limit?: number }): {
  afterSeq: number;
  limit: number | undefined;
} {
  const afterSeq = options?.afterSeq ?? 0;
  const limit = options?.limit;
  if (!Number.isInteger(afterSeq) || afterSeq < 0) throw new RunEventStoreError("EVENT_INVALID");
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new RunEventStoreError("EVENT_INVALID");
  }
  return { afterSeq, limit };
}
