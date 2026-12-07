import type Database from "better-sqlite3";
import type { OwnerScope } from "../../owner/ownerScope.js";
import {
  checkAppendRules,
  normalizeReadOptions,
  RunEventStoreError,
  validateNewEvents,
  type RunEventStore,
} from "../../engine/eventStore.js";
import {
  RUN_EVENT_VERSION,
  runEventSchema,
  type NewRunEvent,
  type RunEvent,
  type StoredRunEvent,
} from "../../engine/events.js";

type EventRow = { seq: number; at: string; v: number; payload_json: string };

export class SqliteRunEventStore implements RunEventStore {
  constructor(private readonly db: Database.Database) {}

  private assertRun(owner: OwnerScope, runId: string): void {
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM runs WHERE run_id = ? AND owner_scope = ?`)
      .get(runId, owner.id);
    if (row === undefined) throw new RunEventStoreError("EVENT_RUN_NOT_FOUND", runId);
  }

  async append(
    owner: OwnerScope,
    runId: string,
    expectedLastSeq: number,
    events: NewRunEvent[],
  ): Promise<{ lastSeq: number }> {
    this.assertRun(owner, runId);
    const parsed = validateNewEvents(runId, events);
    try {
      return this.db.transaction((): { lastSeq: number } => {
        const last = this.db
          .prepare(
            `SELECT seq, payload_json FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1`,
          )
          .get(runId) as { seq: number; payload_json: string } | undefined;
        let lastEvent: RunEvent | undefined;
        if (last !== undefined) {
          try {
            const parsedLast = runEventSchema.safeParse(JSON.parse(last.payload_json));
            if (!parsedLast.success) throw new RunEventStoreError("EVENT_STORAGE_FAILED", runId);
            lastEvent = parsedLast.data;
          } catch (error) {
            if (error instanceof RunEventStoreError) throw error;
            throw new RunEventStoreError("EVENT_STORAGE_FAILED", runId);
          }
        }
        checkAppendRules({
          runId,
          lastSeq: last?.seq ?? 0,
          lastEvent,
          expectedLastSeq,
          events: parsed,
        });
        const insert = this.db.prepare(
          `INSERT INTO run_events (run_id, seq, at, v, type, payload_json) VALUES (?, ?, ?, ?, ?, ?)`,
        );
        let seq = last?.seq ?? 0;
        for (const entry of parsed) {
          seq += 1;
          insert.run(
            runId,
            seq,
            entry.at,
            RUN_EVENT_VERSION,
            entry.event.type,
            JSON.stringify(entry.event),
          );
        }
        return { lastSeq: seq };
      }).immediate();
    } catch (error) {
      if (error instanceof RunEventStoreError) throw error;
      const code = (error as { code?: string }).code;
      if (code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
        throw new RunEventStoreError("EVENT_SEQ_CONFLICT", runId);
      }
      throw new RunEventStoreError("EVENT_STORAGE_FAILED", runId);
    }
  }

  async read(
    owner: OwnerScope,
    runId: string,
    options?: { afterSeq?: number; limit?: number },
  ): Promise<StoredRunEvent[]> {
    this.assertRun(owner, runId);
    const { afterSeq, limit } = normalizeReadOptions(options);
    const rows = this.db
      .prepare(
        `SELECT seq, at, v, payload_json FROM run_events
         WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(runId, afterSeq, limit ?? -1) as EventRow[];
    return rows.map((row) => {
      let event;
      try {
        event = runEventSchema.parse(JSON.parse(row.payload_json));
      } catch {
        throw new RunEventStoreError("EVENT_STORAGE_FAILED", runId);
      }
      return { runId, seq: row.seq, at: row.at, v: RUN_EVENT_VERSION, event };
    });
  }

  async lastSeq(owner: OwnerScope, runId: string): Promise<number> {
    this.assertRun(owner, runId);
    const row = this.db
      .prepare(`SELECT MAX(seq) AS seq FROM run_events WHERE run_id = ?`)
      .get(runId) as { seq: number | null };
    return row.seq ?? 0;
  }
}
