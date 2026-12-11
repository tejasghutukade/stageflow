import { randomUUID } from "node:crypto";
import type { OwnerScope } from "../owner/ownerScope.js";

/** A claim left unfinished longer than this can be taken again. */
export const INBOUND_EVENT_STALE_AFTER_MS = 10 * 60 * 1000;

/** Retention sweep drops inbound events older than this. */
export const INBOUND_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * What the caller did with a claimed event. `error_code` means the attempt
 * failed and the claim is released so a redelivery can try again.
 */
export type InboundResult = {
  runId?: string;
  sessionId?: string;
  fired?: boolean;
  error_code?: string;
};

export type InboundClaim =
  | { status: "fresh"; eventId: string }
  | { status: "duplicate"; eventId: string; result?: InboundResult }
  | { status: "in_progress"; eventId: string };

export type InboundClaimInput = {
  source: string;
  dedupeKey: string;
  receivedAt: string;
  staleAfterMs: number;
};

/**
 * One record of an inbound delivery. No payload is stored.
 * Every method takes the caller's owner; the store never picks one.
 */
export interface InboundEventStore {
  claim(owner: OwnerScope, input: InboundClaimInput): Promise<InboundClaim>;
  complete(owner: OwnerScope, eventId: string, result: InboundResult): Promise<void>;
  prune(owner: OwnerScope, olderThan: string): Promise<number>;
}

type MemoryRow = {
  eventId: string;
  receivedAt: string;
  status: "in_progress" | "completed";
  result?: InboundResult;
};

function rowKey(owner: OwnerScope, source: string, dedupeKey: string): string {
  return `${owner.id}\0${source}\0${dedupeKey}`;
}

export function inboundResultReleasesClaim(result: InboundResult): boolean {
  return typeof result.error_code === "string" && result.error_code.length > 0;
}

function ageMs(receivedAt: string, nowIso: string): number {
  const then = Date.parse(receivedAt);
  const now = Date.parse(nowIso);
  if (Number.isNaN(then) || Number.isNaN(now)) return 0;
  return now - then;
}

export class MemoryInboundEventStore implements InboundEventStore {
  private readonly rows = new Map<string, MemoryRow>();

  async claim(owner: OwnerScope, input: InboundClaimInput): Promise<InboundClaim> {
    const key = rowKey(owner, input.source, input.dedupeKey);
    const existing = this.rows.get(key);
    if (!existing) {
      const eventId = randomUUID();
      this.rows.set(key, { eventId, receivedAt: input.receivedAt, status: "in_progress" });
      return { status: "fresh", eventId };
    }
    if (existing.status === "completed") {
      return { status: "duplicate", eventId: existing.eventId, ...(existing.result ? { result: existing.result } : {}) };
    }
    if (ageMs(existing.receivedAt, input.receivedAt) >= input.staleAfterMs) {
      const eventId = randomUUID();
      this.rows.set(key, { eventId, receivedAt: input.receivedAt, status: "in_progress" });
      return { status: "fresh", eventId };
    }
    return { status: "in_progress", eventId: existing.eventId };
  }

  async complete(owner: OwnerScope, eventId: string, result: InboundResult): Promise<void> {
    for (const [key, row] of this.rows) {
      if (!key.startsWith(`${owner.id}\0`) || row.eventId !== eventId) continue;
      if (inboundResultReleasesClaim(result)) {
        this.rows.delete(key);
        return;
      }
      if (row.status === "in_progress") {
        this.rows.set(key, { ...row, status: "completed", result });
      }
      return;
    }
  }

  async prune(owner: OwnerScope, olderThan: string): Promise<number> {
    let removed = 0;
    for (const [key, row] of this.rows) {
      if (!key.startsWith(`${owner.id}\0`)) continue;
      if (row.receivedAt < olderThan) {
        this.rows.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
