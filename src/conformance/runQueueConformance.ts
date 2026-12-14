import { Clock, Effect, type Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope } from "../owner/ownerScope.js";
import type { QueueEntry, RunQueue } from "../runtime/runQueue.js";

function runWithTestClock<A, E>(effect: Effect.Effect<A, E, Scope.Scope | TestClock.TestClock>): Promise<A> {
  return Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));
}

const OTHER = ownerScope("other");

function entry(runId: string, projectRoot = "/p/a", callerId: string | null = null): QueueEntry {
  return { runId, projectRoot, callerId, createdAt: "2026-01-01T00:00:00.000Z" };
}

const claimInput = { holderId: "h1", leaseMs: 1000 };

async function drain(queue: RunQueue): Promise<string[]> {
  const ids: string[] = [];
  for (;;) {
    const claimed = await queue.claim(claimInput);
    if (claimed === undefined) return ids;
    ids.push(claimed.entry.runId);
    await queue.release(claimed.leaseId, "started");
  }
}

/** Behaviour every `RunQueue` shares. `make` gets the clock leases are measured on. */
export function defineRunQueueConformance(name: string, make: (now: () => number) => RunQueue): void {
  describe(`run queue conformance: ${name}`, () => {
    const fresh = (): RunQueue => make(() => Date.now());

    it("serves a key first in, first out", async () => {
      const queue = fresh();
      for (const id of ["r1", "r2", "r3"]) await queue.enqueue(LOCAL_OWNER, entry(id));
      expect(await drain(queue)).toEqual(["r1", "r2", "r3"]);
    });

    it("reports the queue size as the position of a new entry", async () => {
      const queue = fresh();
      expect(await queue.enqueue(LOCAL_OWNER, entry("r1"))).toEqual({ position: 1 });
      expect(await queue.enqueue(LOCAL_OWNER, entry("r2", "/p/b"))).toEqual({ position: 2 });
      expect(await queue.size()).toBe(2);
    });

    it("rotates across project roots", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("a1", "/p/a"));
      await queue.enqueue(LOCAL_OWNER, entry("a2", "/p/a"));
      await queue.enqueue(LOCAL_OWNER, entry("b1", "/p/b"));
      await queue.enqueue(LOCAL_OWNER, entry("b2", "/p/b"));
      expect(await drain(queue)).toEqual(["a1", "b1", "a2", "b2"]);
    });

    it("rotates across owners that share a project root", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("l1"));
      await queue.enqueue(LOCAL_OWNER, entry("l2"));
      await queue.enqueue(OTHER, entry("o1"));
      expect(await drain(queue)).toEqual(["l1", "o1", "l2"]);
    });

    it("does not let a key with 100 entries delay another key past one rotation", async () => {
      const queue = fresh();
      for (let i = 0; i < 100; i++) await queue.enqueue(LOCAL_OWNER, entry(`a${i}`, "/p/a"));
      await queue.enqueue(LOCAL_OWNER, entry("b0", "/p/b"));
      const first = await queue.claim(claimInput);
      const second = await queue.claim(claimInput);
      expect(first?.entry.runId).toBe("a0");
      expect(second?.entry.runId).toBe("b0");
    });

    it("gives each entry to at most one of concurrent claims", async () => {
      const queue = fresh();
      for (let i = 0; i < 5; i++) await queue.enqueue(LOCAL_OWNER, entry(`r${i}`, `/p/${i % 2}`));
      const claims = await Promise.all(
        Array.from({ length: 12 }, (_, i) => queue.claim({ holderId: `h${i}`, leaseMs: 1000 })),
      );
      const ids = claims.flatMap((c) => (c === undefined ? [] : [c.entry.runId]));
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
    });

    it("returns the owner with a claim", async () => {
      const queue = fresh();
      await queue.enqueue(OTHER, entry("o1"));
      const claimed = await queue.claim(claimInput);
      expect(claimed?.owner.id).toBe("other");
      expect(claimed?.entry).toEqual(entry("o1"));
    });

    it("hides a claimed entry from the size and from other claims", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      const claimed = await queue.claim(claimInput);
      expect(claimed).toBeDefined();
      expect(await queue.size()).toBe(0);
      expect(await queue.claim(claimInput)).toBeUndefined();
    });

    it("requeue_front puts the entry back ahead of its key", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      await queue.enqueue(LOCAL_OWNER, entry("r2"));
      const claimed = await queue.claim(claimInput);
      await queue.release(claimed?.leaseId ?? "", "requeue_front");
      expect(await queue.size()).toBe(2);
      expect(await drain(queue)).toEqual(["r1", "r2"]);
    });

    it("started and removed drop the entry for good", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      await queue.enqueue(LOCAL_OWNER, entry("r2"));
      const first = await queue.claim(claimInput);
      const second = await queue.claim(claimInput);
      await queue.release(first?.leaseId ?? "", "started");
      await queue.release(second?.leaseId ?? "", "removed");
      expect(await queue.size()).toBe(0);
      expect(await queue.claim(claimInput)).toBeUndefined();
    });

    it("ignores a release for a lease it no longer holds", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      const claimed = await queue.claim(claimInput);
      await queue.release(claimed?.leaseId ?? "", "started");
      await queue.release(claimed?.leaseId ?? "", "requeue_front");
      expect(await queue.size()).toBe(0);
    });

    it("skips the project roots and callers it is told to", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("a1", "/p/a"));
      await queue.enqueue(LOCAL_OWNER, entry("b1", "/p/b", "Alice"));
      await queue.enqueue(LOCAL_OWNER, entry("c1", "/p/c"));
      const skipped = await queue.claim({
        ...claimInput,
        skip: { projectRoots: new Set(["/p/a"]), callerIds: new Set(["alice"]) },
      });
      expect(skipped?.entry.runId).toBe("c1");
    });

    it("removes an entry and reports whether it was there", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      await queue.enqueue(LOCAL_OWNER, entry("r2"));
      expect(await queue.remove(LOCAL_OWNER, "r1")).toBe(true);
      expect(await queue.remove(LOCAL_OWNER, "r1")).toBe(false);
      expect(await drain(queue)).toEqual(["r2"]);
    });

    it("removes a claimed entry so its release changes nothing", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      const claimed = await queue.claim(claimInput);
      expect(await queue.remove(LOCAL_OWNER, "r1")).toBe(true);
      await queue.release(claimed?.leaseId ?? "", "requeue_front");
      expect(await queue.size()).toBe(0);
    });

    it("reports positions in service order", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("a1", "/p/a"));
      await queue.enqueue(LOCAL_OWNER, entry("a2", "/p/a"));
      await queue.enqueue(LOCAL_OWNER, entry("b1", "/p/b"));
      expect(await queue.position(LOCAL_OWNER, "a1")).toBe(1);
      expect(await queue.position(LOCAL_OWNER, "b1")).toBe(2);
      expect(await queue.position(LOCAL_OWNER, "a2")).toBe(3);
      expect(await queue.position(LOCAL_OWNER, "missing")).toBeUndefined();
    });

    it("keeps one owner from removing or seeing another owner's entries", async () => {
      const queue = fresh();
      await queue.enqueue(LOCAL_OWNER, entry("r1"));
      expect(await queue.remove(OTHER, "r1")).toBe(false);
      expect(await queue.position(OTHER, "r1")).toBeUndefined();
      expect(await queue.position(LOCAL_OWNER, "r1")).toBe(1);
      expect(await queue.remove(LOCAL_OWNER, "r1")).toBe(true);
    });

    it("returns an entry to the front when its lease expires", async () => {
      await runWithTestClock(
        Effect.gen(function* () {
          const clock = yield* Clock.clockWith(Effect.succeed);
          const queue = make(() => clock.currentTimeMillisUnsafe());
          yield* Effect.promise(async () => {
            await queue.enqueue(LOCAL_OWNER, entry("r1"));
            await queue.enqueue(LOCAL_OWNER, entry("r2"));
            const held = await queue.claim({ holderId: "h1", leaseMs: 1000 });
            expect(held?.entry.runId).toBe("r1");
          });
          yield* TestClock.adjust(999);
          yield* Effect.promise(async () => {
            expect(await queue.size()).toBe(1);
          });
          yield* TestClock.adjust(1);
          yield* Effect.promise(async () => {
            expect(await queue.size()).toBe(2);
            expect((await queue.claim(claimInput))?.entry.runId).toBe("r1");
          });
        }),
      );
    });

    it("ignores a release that arrives after the lease expired and was reclaimed", async () => {
      await runWithTestClock(
        Effect.gen(function* () {
          const clock = yield* Clock.clockWith(Effect.succeed);
          const queue = make(() => clock.currentTimeMillisUnsafe());
          const stale = yield* Effect.promise(async () => {
            await queue.enqueue(LOCAL_OWNER, entry("r1"));
            return queue.claim({ holderId: "h1", leaseMs: 1000 });
          });
          yield* TestClock.adjust(1000);
          yield* Effect.promise(async () => {
            const fresh = await queue.claim({ holderId: "h2", leaseMs: 1000 });
            expect(fresh?.entry.runId).toBe("r1");
            await queue.release(stale?.leaseId ?? "", "removed");
            expect(await queue.remove(LOCAL_OWNER, "r1")).toBe(true);
          });
        }),
      );
    });
  });
}
