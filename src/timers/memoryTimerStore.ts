import { randomUUID } from "node:crypto";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ClaimedTimer, TimerRecord, TimerStore } from "./timerStore.js";

type Row = TimerRecord & { claimToken?: string; claimExpiresAt?: string };

/** In-memory `TimerStore` for tests. Same contract as the SQLite store. */
export class MemoryTimerStore implements TimerStore {
  private readonly rows = new Map<string, Row>();

  private key(owner: OwnerScope, timerId: string): string {
    return `${owner.id}\u0000${timerId}`;
  }

  async set(timer: TimerRecord): Promise<void> {
    this.rows.set(this.key(timer.owner, timer.timerId), {
      owner: timer.owner,
      timerId: timer.timerId,
      kind: timer.kind,
      dueAt: timer.dueAt,
      payload: structuredClone(timer.payload),
    });
  }

  async cancel(owner: OwnerScope, timerId: string): Promise<void> {
    this.rows.delete(this.key(owner, timerId));
  }

  async claimDue(input: { now: string; limit: number; leaseMs: number }): Promise<ClaimedTimer[]> {
    const expires = new Date(Date.parse(input.now) + input.leaseMs).toISOString();
    const due = [...this.rows.values()]
      .filter(
        (row) =>
          row.dueAt <= input.now &&
          (row.claimToken === undefined ||
            row.claimExpiresAt === undefined ||
            row.claimExpiresAt <= input.now),
      )
      .sort((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0))
      .slice(0, Math.max(0, input.limit));
    return due.map((row) => {
      row.claimToken = randomUUID();
      row.claimExpiresAt = expires;
      return {
        owner: row.owner,
        timerId: row.timerId,
        kind: row.kind,
        dueAt: row.dueAt,
        payload: structuredClone(row.payload),
        claimToken: row.claimToken,
      };
    });
  }

  async complete(owner: OwnerScope, timerId: string, claimToken: string): Promise<void> {
    const key = this.key(owner, timerId);
    if (this.rows.get(key)?.claimToken === claimToken) this.rows.delete(key);
  }

  async nextDueAt(): Promise<string | undefined> {
    let earliest: string | undefined;
    for (const row of this.rows.values()) {
      if (earliest === undefined || row.dueAt < earliest) earliest = row.dueAt;
    }
    return earliest;
  }
}
