import { describe, expect, it } from "vitest";
import {
  INBOUND_EVENT_STALE_AFTER_MS,
  type InboundEventStore,
} from "../../src/inbound/inboundEventStore.js";
import { LOCAL_OWNER, ownerScope } from "../../src/owner/ownerScope.js";

const OTHER = ownerScope("other");
const SOURCE = "webhook:root::hook";
const KEY = "delivery-1";
const NOW = "2026-06-01T00:00:00.000Z";

/** Shared behaviour every `InboundEventStore` implementation must have. */
export function inboundEventStoreConformance(
  name: string,
  create: () => Promise<InboundEventStore> | InboundEventStore,
): void {
  describe(`InboundEventStore conformance: ${name}`, () => {
    it("lets exactly one of two concurrent claims win", async () => {
      const store = await create();
      const claims = await Promise.all(
        Array.from({ length: 8 }, () =>
          store.claim(LOCAL_OWNER, {
            source: SOURCE,
            dedupeKey: KEY,
            receivedAt: NOW,
            staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
          }),
        ),
      );
      expect(claims.filter((claim) => claim.status === "fresh")).toHaveLength(1);
      expect(claims.filter((claim) => claim.status === "in_progress" || claim.status === "duplicate")).toHaveLength(7);
    });

    it("returns the completed result for a duplicate", async () => {
      const store = await create();
      const fresh = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: NOW,
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      expect(fresh.status).toBe("fresh");
      if (fresh.status !== "fresh") return;
      await store.complete(LOCAL_OWNER, fresh.eventId, { runId: "run-1" });
      const again = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: "2026-06-01T00:01:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      expect(again).toMatchObject({ status: "duplicate", eventId: fresh.eventId, result: { runId: "run-1" } });
    });

    it("reports in_progress until the claim is stale, then allows a new claim", async () => {
      const store = await create();
      const fresh = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: NOW,
        staleAfterMs: 60_000,
      });
      expect(fresh.status).toBe("fresh");
      const busy = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: "2026-06-01T00:00:30.000Z",
        staleAfterMs: 60_000,
      });
      expect(busy.status).toBe("in_progress");
      const reclaimed = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: "2026-06-01T00:01:00.000Z",
        staleAfterMs: 60_000,
      });
      expect(reclaimed.status).toBe("fresh");
      if (fresh.status === "fresh" && reclaimed.status === "fresh") {
        expect(reclaimed.eventId).not.toBe(fresh.eventId);
      }
    });

    it("does not show one owner's key to another", async () => {
      const store = await create();
      await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: NOW,
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      const other = await store.claim(OTHER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: NOW,
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      expect(other.status).toBe("fresh");
    });

    it("releases a claim completed with an error so the next delivery is fresh", async () => {
      const store = await create();
      const fresh = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: NOW,
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      if (fresh.status !== "fresh") throw new Error("expected a fresh claim");
      await store.complete(LOCAL_OWNER, fresh.eventId, { fired: false, error_code: "trigger.fire_failed" });
      const again = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: KEY,
        receivedAt: "2026-06-01T00:01:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      expect(again.status).toBe("fresh");
    });

    it("prunes only that owner's events older than the cutoff", async () => {
      const store = await create();
      const old = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: "old",
        receivedAt: "2026-01-01T00:00:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      const kept = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: "new",
        receivedAt: "2026-06-01T00:00:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      const other = await store.claim(OTHER, {
        source: SOURCE,
        dedupeKey: "old",
        receivedAt: "2026-01-01T00:00:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      if (old.status !== "fresh" || kept.status !== "fresh" || other.status !== "fresh") {
        throw new Error("expected fresh claims");
      }
      await store.complete(LOCAL_OWNER, old.eventId, { fired: false });
      await store.complete(LOCAL_OWNER, kept.eventId, { fired: false });
      await store.complete(OTHER, other.eventId, { fired: false });
      expect(await store.prune(LOCAL_OWNER, "2026-03-01T00:00:00.000Z")).toBe(1);
      const oldAgain = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: "old",
        receivedAt: "2026-06-02T00:00:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      const keptAgain = await store.claim(LOCAL_OWNER, {
        source: SOURCE,
        dedupeKey: "new",
        receivedAt: "2026-06-02T00:00:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      const otherAgain = await store.claim(OTHER, {
        source: SOURCE,
        dedupeKey: "old",
        receivedAt: "2026-06-02T00:00:00.000Z",
        staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
      });
      expect(oldAgain.status).toBe("fresh");
      expect(keptAgain.status).toBe("duplicate");
      expect(otherAgain.status).toBe("duplicate");
    });
  });
}
