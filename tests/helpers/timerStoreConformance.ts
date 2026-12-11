import { describe, expect, it } from "vitest";
import { ownerScope, LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import type { TimerRecord, TimerStore } from "../../src/timers/timerStore.js";

const OTHER = ownerScope("other");

function timer(partial: Partial<TimerRecord> & { timerId: string; dueAt: string }): TimerRecord {
  return { owner: LOCAL_OWNER, kind: "trigger.schedule", payload: { n: 1 }, ...partial };
}

/** Shared behaviour every `TimerStore` implementation must have. */
export function timerStoreConformance(name: string, create: () => Promise<TimerStore> | TimerStore): void {
  describe(`TimerStore conformance: ${name}`, () => {
    const NOW = "2026-01-01T00:00:00.000Z";
    const PAST = "2025-12-31T23:59:00.000Z";
    const FUTURE = "2026-01-01T01:00:00.000Z";

    it("upserts by (owner, timerId), replacing dueAt and payload", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: FUTURE, payload: { v: 1 } }));
      await store.set(timer({ timerId: "a", dueAt: PAST, payload: { v: 2 } }));
      const claimed = await store.claimDue({ now: NOW, limit: 10, leaseMs: 1000 });
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({ timerId: "a", dueAt: PAST, payload: { v: 2 }, kind: "trigger.schedule" });
      expect(claimed[0]?.owner.id).toBe("local");
    });

    it("cancel removes the timer and ignores unknown ones", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: PAST }));
      await store.cancel(LOCAL_OWNER, "a");
      await store.cancel(LOCAL_OWNER, "missing");
      expect(await store.claimDue({ now: NOW, limit: 10, leaseMs: 1000 })).toEqual([]);
      expect(await store.nextDueAt()).toBeUndefined();
    });

    it("claimDue returns only due timers, oldest first, up to the limit", async () => {
      const store = await create();
      await store.set(timer({ timerId: "later", dueAt: "2025-12-31T23:59:30.000Z" }));
      await store.set(timer({ timerId: "earlier", dueAt: PAST }));
      await store.set(timer({ timerId: "future", dueAt: FUTURE }));
      const first = await store.claimDue({ now: NOW, limit: 1, leaseMs: 1000 });
      expect(first.map((t) => t.timerId)).toEqual(["earlier"]);
      const second = await store.claimDue({ now: NOW, limit: 10, leaseMs: 1000 });
      expect(second.map((t) => t.timerId)).toEqual(["later"]);
    });

    it("two concurrent claims never return the same timer", async () => {
      const store = await create();
      for (let i = 0; i < 6; i += 1) await store.set(timer({ timerId: `t${i}`, dueAt: PAST }));
      const [a, b] = await Promise.all([
        store.claimDue({ now: NOW, limit: 4, leaseMs: 1000 }),
        store.claimDue({ now: NOW, limit: 4, leaseMs: 1000 }),
      ]);
      const ids = [...a, ...b].map((t) => t.timerId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(6);
    });

    it("an expired claim can be claimed again; a live one cannot", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: PAST }));
      const first = await store.claimDue({ now: NOW, limit: 1, leaseMs: 60_000 });
      expect(first).toHaveLength(1);
      expect(await store.claimDue({ now: "2026-01-01T00:00:30.000Z", limit: 1, leaseMs: 60_000 })).toEqual([]);
      const again = await store.claimDue({ now: "2026-01-01T00:01:00.000Z", limit: 1, leaseMs: 60_000 });
      expect(again).toHaveLength(1);
      expect(again[0]?.claimToken).not.toBe(first[0]?.claimToken);
    });

    it("complete deletes a claimed timer", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: PAST }));
      const [claimed] = await store.claimDue({ now: NOW, limit: 1, leaseMs: 1000 });
      await store.complete(LOCAL_OWNER, "a", claimed!.claimToken);
      expect(await store.nextDueAt()).toBeUndefined();
    });

    it("complete with a stale or wrong token leaves the row", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: PAST }));
      await store.claimDue({ now: NOW, limit: 1, leaseMs: 1000 });
      await store.complete(LOCAL_OWNER, "a", "not-the-token");
      expect(await store.nextDueAt()).toBe(PAST);
    });

    it("complete after a re-set keeps the new row", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: PAST }));
      const [claimed] = await store.claimDue({ now: NOW, limit: 1, leaseMs: 1000 });
      await store.set(timer({ timerId: "a", dueAt: FUTURE, payload: { v: 9 } }));
      await store.complete(LOCAL_OWNER, "a", claimed!.claimToken);
      expect(await store.nextDueAt()).toBe(FUTURE);
      const later = await store.claimDue({ now: "2026-01-01T02:00:00.000Z", limit: 1, leaseMs: 1000 });
      expect(later[0]).toMatchObject({ timerId: "a", payload: { v: 9 } });
    });

    it("isolates owners", async () => {
      const store = await create();
      await store.set(timer({ timerId: "a", dueAt: PAST }));
      await store.set(timer({ owner: OTHER, timerId: "a", dueAt: PAST, payload: { who: "other" } }));
      const claimed = await store.claimDue({ now: NOW, limit: 10, leaseMs: 1000 });
      expect(claimed).toHaveLength(2);
      await store.cancel(OTHER, "a");
      const rest = await store.claimDue({ now: "2026-01-01T00:10:00.000Z", limit: 10, leaseMs: 1000 });
      expect(rest.map((t) => t.owner.id)).toEqual(["local"]);
      const other = claimed.find((t) => t.owner.id === "other")!;
      await store.complete(LOCAL_OWNER, "a", other.claimToken);
      expect(await store.nextDueAt()).toBe(PAST);
    });

    it("nextDueAt is the earliest due time, claimed or not", async () => {
      const store = await create();
      expect(await store.nextDueAt()).toBeUndefined();
      await store.set(timer({ timerId: "a", dueAt: FUTURE }));
      await store.set(timer({ timerId: "b", dueAt: PAST }));
      expect(await store.nextDueAt()).toBe(PAST);
    });
  });
}
