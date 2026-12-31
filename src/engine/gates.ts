import type { OwnerScope } from "../owner/ownerScope.js";
import type { OperatorActor } from "../types/operatorActor.js";
import { readGateWindows, type GateRef } from "./decide.js";
import { engineAwait } from "./engineAwait.js";
import { EngineError } from "./errors.js";
import { RunEventStoreError, type RunEventStore } from "./eventStore.js";
import type { StoredRunEvent } from "./events.js";

export type OpenGate = GateRef & {
  stageInstanceId: string;
  attempt: number;
};

/** Gates that are open: a `GateOpened` in the current window with no matching answer. */
export function openGates(events: readonly StoredRunEvent[]): OpenGate[] {
  const open: Array<OpenGate & { order: number }> = [];
  for (const slots of readGateWindows(events).values()) {
    for (const slot of slots) {
      if (slot.answered) continue;
      open.push({
        stageInstanceId: slot.stageInstanceId,
        attempt: slot.attempt,
        gateId: slot.gateId,
        kind: slot.kind,
        prompt: slot.prompt,
        order: slot.order,
      });
    }
  }
  open.sort((a, b) => a.order - b.order);
  return open.map(({ stageInstanceId, attempt, gateId, kind, prompt }) => ({
    stageInstanceId,
    attempt,
    gateId,
    kind,
    prompt,
  }));
}

/**
 * Appends `GateAnswered` for one open gate. Does not start the engine again.
 * Retries once when the append loses a race, after checking the gate is still open.
 */
export async function answerGate(input: {
  store: RunEventStore;
  owner: OwnerScope;
  runId: string;
  gateId: string;
  answer: unknown;
  at: string;
  actor?: OperatorActor;
}): Promise<void> {
  const once = async (): Promise<void> => {
    const events = await engineAwait(() => input.store.read(input.owner, input.runId));
    if (events.some((entry) => entry.event.type === "RunFinished")) {
      throw new EngineError("ENGINE_RUN_FINISHED", [input.runId]);
    }
    const open = openGates(events);
    const gate = open.find((candidate) => candidate.gateId === input.gateId);
    if (gate === undefined) throw gateError(events, input.gateId);
    const last = events.length === 0 ? 0 : events[events.length - 1]!.seq;
    await engineAwait(() =>
      input.store.append(input.owner, input.runId, last, [
        { at: input.at, event: { type: "GateAnswered", gateId: input.gateId, answer: input.answer, ...(input.actor ? { actor: input.actor } : {}) } },
      ]),
    );
  };

  try {
    await once();
  } catch (error) {
    if (error instanceof RunEventStoreError && error.code === "EVENT_SEQ_CONFLICT") {
      await once();
      return;
    }
    throw error;
  }
}

function gateError(events: readonly StoredRunEvent[], gateId: string): EngineError {
  for (const slots of readGateWindows(events).values()) {
    const slot = slots.find((candidate) => candidate.gateId === gateId);
    if (slot?.answered) return new EngineError("ENGINE_GATE_ALREADY_ANSWERED", [gateId]);
  }
  let opened = false;
  let answered = false;
  for (const { event } of events) {
    if (event.type === "GateOpened" && event.gateId === gateId) {
      opened = true;
      answered = false;
    } else if (event.type === "GateAnswered" && event.gateId === gateId && opened) {
      answered = true;
    }
  }
  return new EngineError(
    opened && answered ? "ENGINE_GATE_ALREADY_ANSWERED" : "ENGINE_GATE_NOT_FOUND",
    [gateId],
  );
}
