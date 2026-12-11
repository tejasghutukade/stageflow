import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { ownerScope } from "../../owner/ownerScope.js";
import type { ClaimedTimer, TimerKind, TimerRecord, TimerStore } from "../../timers/timerStore.js";

type Row = {
  owner_scope: string;
  timer_id: string;
  kind: string;
  due_at: string;
  payload_json: string;
};

export class SqliteTimerStore implements TimerStore {
  constructor(private readonly db: Database.Database) {}

  async set(timer: TimerRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO timers (owner_scope, timer_id, kind, due_at, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_scope, timer_id) DO UPDATE SET
           kind = excluded.kind,
           due_at = excluded.due_at,
           payload_json = excluded.payload_json,
           version = timers.version + 1,
           claim_token = NULL,
           claim_expires_at = NULL`,
      )
      .run(
        timer.owner.id,
        timer.timerId,
        timer.kind,
        timer.dueAt,
        JSON.stringify(timer.payload ?? null),
      );
  }

  async cancel(owner: OwnerScope, timerId: string): Promise<void> {
    this.db.prepare(`DELETE FROM timers WHERE owner_scope = ? AND timer_id = ?`).run(owner.id, timerId);
  }

  async claimDue(input: { now: string; limit: number; leaseMs: number }): Promise<ClaimedTimer[]> {
    const expires = new Date(Date.parse(input.now) + input.leaseMs).toISOString();
    return this.db.transaction((): ClaimedTimer[] => {
      const rows = this.db
        .prepare(
          `SELECT owner_scope, timer_id, kind, due_at, payload_json FROM timers
           WHERE due_at <= @now AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= @now)
           ORDER BY due_at, owner_scope, timer_id
           LIMIT @limit`,
        )
        .all({ now: input.now, limit: Math.max(0, input.limit) }) as Row[];
      const claim = this.db.prepare(
        `UPDATE timers SET claim_token = ?, claim_expires_at = ? WHERE owner_scope = ? AND timer_id = ?`,
      );
      return rows.map((row) => {
        const claimToken = randomUUID();
        claim.run(claimToken, expires, row.owner_scope, row.timer_id);
        return {
          owner: ownerScope(row.owner_scope),
          timerId: row.timer_id,
          kind: row.kind as TimerKind,
          dueAt: row.due_at,
          payload: JSON.parse(row.payload_json) as unknown,
          claimToken,
        };
      });
    })();
  }

  async complete(owner: OwnerScope, timerId: string, claimToken: string): Promise<void> {
    // `set` clears the claim, so a timer set again since the claim no longer matches.
    this.db
      .prepare(`DELETE FROM timers WHERE owner_scope = ? AND timer_id = ? AND claim_token = ?`)
      .run(owner.id, timerId, claimToken);
  }

  async nextDueAt(): Promise<string | undefined> {
    const row = this.db.prepare(`SELECT MIN(due_at) AS due_at FROM timers`).get() as
      | { due_at: string | null }
      | undefined;
    return row?.due_at ?? undefined;
  }
}
