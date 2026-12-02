import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import {
  checkAppendRules,
  normalizeReadOptions,
  RunEventStoreError,
  validateNewEvents,
  type RunEventStore,
} from "./eventStore.js";
import { RUN_EVENT_VERSION, type NewRunEvent, type StoredRunEvent } from "./events.js";

type MemoryRun = { owner: OwnerScope; events: StoredRunEvent[] };

export class MemoryRunEventStore implements RunEventStore {
  private readonly runs = new Map<string, MemoryRun>();

  /** Stands in for a row in `runs`. */
  registerRun(owner: OwnerScope, runId: string): void {
    if (!this.runs.has(runId)) this.runs.set(runId, { owner, events: [] });
  }

  deleteRun(runId: string): void {
    this.runs.delete(runId);
  }

  private find(owner: OwnerScope, runId: string): MemoryRun {
    const run = this.runs.get(runId);
    if (run === undefined || !sameOwner(run.owner, owner)) {
      throw new RunEventStoreError("EVENT_RUN_NOT_FOUND", runId);
    }
    return run;
  }

  async append(
    owner: OwnerScope,
    runId: string,
    expectedLastSeq: number,
    events: NewRunEvent[],
  ): Promise<{ lastSeq: number }> {
    const run = this.find(owner, runId);
    const parsed = validateNewEvents(runId, events);
    const last = run.events[run.events.length - 1];
    checkAppendRules({
      runId,
      lastSeq: last?.seq ?? 0,
      lastEventType: last?.event.type,
      expectedLastSeq,
      events: parsed,
    });
    let seq = last?.seq ?? 0;
    for (const entry of parsed) {
      seq += 1;
      run.events.push({
        runId,
        seq,
        at: entry.at,
        v: RUN_EVENT_VERSION,
        event: structuredClone(entry.event),
      });
    }
    return { lastSeq: seq };
  }

  async read(
    owner: OwnerScope,
    runId: string,
    options?: { afterSeq?: number; limit?: number },
  ): Promise<StoredRunEvent[]> {
    const run = this.find(owner, runId);
    const { afterSeq, limit } = normalizeReadOptions(options);
    const rows = run.events.filter((e) => e.seq > afterSeq);
    return structuredClone(limit === undefined ? rows : rows.slice(0, limit));
  }

  async lastSeq(owner: OwnerScope, runId: string): Promise<number> {
    const run = this.find(owner, runId);
    return run.events[run.events.length - 1]?.seq ?? 0;
  }
}

export function createMemoryRunEventStore(): MemoryRunEventStore {
  return new MemoryRunEventStore();
}
