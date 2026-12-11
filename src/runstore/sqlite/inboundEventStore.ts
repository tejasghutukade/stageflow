import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  inboundResultReleasesClaim,
  type InboundClaim,
  type InboundClaimInput,
  type InboundEventStore,
  type InboundResult,
} from "../../inbound/inboundEventStore.js";
import type { OwnerScope } from "../../owner/ownerScope.js";

type Row = {
  event_id: string;
  received_at: string;
  status: "in_progress" | "completed";
  result_json: string | null;
};

function ageMs(receivedAt: string, nowIso: string): number {
  const then = Date.parse(receivedAt);
  const now = Date.parse(nowIso);
  if (Number.isNaN(then) || Number.isNaN(now)) return 0;
  return now - then;
}

function readResult(json: string | null): InboundResult | undefined {
  if (json === null || json === "") return undefined;
  try {
    const value = JSON.parse(json) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as InboundResult;
  } catch {
    return undefined;
  }
}

export class SqliteInboundEventStore implements InboundEventStore {
  constructor(private readonly db: Database.Database) {}

  async claim(owner: OwnerScope, input: InboundClaimInput): Promise<InboundClaim> {
    return this.db.transaction(() => this.claimInTransaction(owner, input))();
  }

  private claimInTransaction(owner: OwnerScope, input: InboundClaimInput): InboundClaim {
    const eventId = randomUUID();
    const inserted = this.db
      .prepare(
        `INSERT INTO inbound_events (owner_scope, source, dedupe_key, event_id, received_at, status, result_json)
         VALUES (?, ?, ?, ?, ?, 'in_progress', NULL)
         ON CONFLICT(owner_scope, source, dedupe_key) DO NOTHING`,
      )
      .run(owner.id, input.source, input.dedupeKey, eventId, input.receivedAt);
    if (inserted.changes === 1) return { status: "fresh", eventId };

    const row = this.read(owner, input.source, input.dedupeKey);
    if (!row) return { status: "fresh", eventId };
    if (row.status === "completed") {
      const result = readResult(row.result_json);
      return { status: "duplicate", eventId: row.event_id, ...(result ? { result } : {}) };
    }
    if (ageMs(row.received_at, input.receivedAt) < input.staleAfterMs) {
      return { status: "in_progress", eventId: row.event_id };
    }
    const reclaimed = randomUUID();
    const updated = this.db
      .prepare(
        `UPDATE inbound_events
         SET event_id = ?, received_at = ?, status = 'in_progress', result_json = NULL
         WHERE owner_scope = ? AND source = ? AND dedupe_key = ? AND event_id = ? AND status = 'in_progress'`,
      )
      .run(reclaimed, input.receivedAt, owner.id, input.source, input.dedupeKey, row.event_id);
    if (updated.changes === 1) return { status: "fresh", eventId: reclaimed };
    const again = this.read(owner, input.source, input.dedupeKey);
    if (!again || again.status === "in_progress") {
      return { status: "in_progress", eventId: again?.event_id ?? row.event_id };
    }
    const result = readResult(again.result_json);
    return { status: "duplicate", eventId: again.event_id, ...(result ? { result } : {}) };
  }

  async complete(owner: OwnerScope, eventId: string, result: InboundResult): Promise<void> {
    if (inboundResultReleasesClaim(result)) {
      this.db.prepare(`DELETE FROM inbound_events WHERE owner_scope = ? AND event_id = ?`).run(owner.id, eventId);
      return;
    }
    this.db
      .prepare(
        `UPDATE inbound_events
         SET status = 'completed', result_json = ?
         WHERE owner_scope = ? AND event_id = ? AND status = 'in_progress'`,
      )
      .run(JSON.stringify(result), owner.id, eventId);
  }

  async prune(owner: OwnerScope, olderThan: string): Promise<number> {
    return this.db
      .prepare(`DELETE FROM inbound_events WHERE owner_scope = ? AND received_at < ?`)
      .run(owner.id, olderThan).changes;
  }

  /** Retention: every owner's events older than `olderThan`. */
  pruneOlderThan(olderThan: string): number {
    return this.db.prepare(`DELETE FROM inbound_events WHERE received_at < ?`).run(olderThan).changes;
  }

  private read(owner: OwnerScope, source: string, dedupeKey: string): Row | undefined {
    return this.db
      .prepare(
        `SELECT event_id, received_at, status, result_json
         FROM inbound_events
         WHERE owner_scope = ? AND source = ? AND dedupe_key = ?`,
      )
      .get(owner.id, source, dedupeKey) as Row | undefined;
  }
}
