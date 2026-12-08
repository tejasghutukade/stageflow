import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunEventStoreError, type RunEventStore } from "../../src/engine/eventStore.js";
import type { NewRunEvent, RunEvent } from "../../src/engine/events.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../../src/owner/ownerScope.js";

export type RunEventStoreFixture = {
  store: RunEventStore;
  /** Create a run row owned by `owner`. */
  createRun(owner: OwnerScope, runId: string): void | Promise<void>;
  dispose?: () => Promise<void>;
};

const AT = "2026-12-02T10:00:00.000Z";

export function ev(event: RunEvent): NewRunEvent {
  return { at: AT, event };
}

export const started = (): NewRunEvent =>
  ev({ type: "RunStarted", pipelineId: "p", revision: null, dag: { stage_ids: ["a"] } as never });
export const scheduled = (stageInstanceId = "a", attempt = 1): NewRunEvent =>
  ev({ type: "StageScheduled", stageInstanceId, attempt });
export const finished = (): NewRunEvent => ev({ type: "RunFinished", status: "succeeded" });
const finishedFailed = (): NewRunEvent => ev({ type: "RunFinished", status: "failed" });
const finishedCancelled = (): NewRunEvent => ev({ type: "RunFinished", status: "cancelled" });

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof RunEventStoreError) return error.code;
    throw error;
  }
}

export function describeRunEventStoreConformance(
  name: string,
  make: () => RunEventStoreFixture | Promise<RunEventStoreFixture>,
): void {
  describe(`RunEventStore conformance: ${name}`, () => {
    let fixture: RunEventStoreFixture;
    let store: RunEventStore;
    const owner = LOCAL_OWNER;

    beforeEach(async () => {
      fixture = await make();
      store = fixture.store;
      await fixture.createRun(owner, "r1");
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("appends and reads back with seq starting at 1 and no gaps", async () => {
      expect(await store.lastSeq(owner, "r1")).toBe(0);
      expect(await store.append(owner, "r1", 0, [started(), scheduled()])).toEqual({ lastSeq: 2 });
      expect(await store.append(owner, "r1", 2, [scheduled("b")])).toEqual({ lastSeq: 3 });
      const rows = await store.read(owner, "r1");
      expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
      expect(rows.every((r) => r.runId === "r1" && r.v === 1 && r.at === AT)).toBe(true);
      expect(rows[0]?.event.type).toBe("RunStarted");
      expect(rows[2]?.event).toEqual({ type: "StageScheduled", stageInstanceId: "b", attempt: 1 });
      expect(await store.lastSeq(owner, "r1")).toBe(3);
    });

    it("is atomic: one invalid event in a batch writes nothing", async () => {
      const bad = ev({ type: "StageScheduled", stageInstanceId: "", attempt: 0 });
      expect(await code(store.append(owner, "r1", 0, [started(), bad]))).toBe("EVENT_INVALID");
      expect(await store.lastSeq(owner, "r1")).toBe(0);
      expect(await store.read(owner, "r1")).toEqual([]);
    });

    it("rejects an empty batch and a bad timestamp as invalid", async () => {
      expect(await code(store.append(owner, "r1", 0, []))).toBe("EVENT_INVALID");
      expect(await code(store.append(owner, "r1", 0, [{ ...started(), at: "yesterday" }]))).toBe(
        "EVENT_INVALID",
      );
    });

    it("gives exactly one of two appends with the same expectedLastSeq a conflict", async () => {
      await store.append(owner, "r1", 0, [started()]);
      const results = await Promise.all([
        code(store.append(owner, "r1", 1, [scheduled("a")])),
        code(store.append(owner, "r1", 1, [scheduled("b")])),
      ]);
      expect(results.filter((r) => r === undefined)).toHaveLength(1);
      expect(results.filter((r) => r === "EVENT_SEQ_CONFLICT")).toHaveLength(1);
      expect(await store.lastSeq(owner, "r1")).toBe(2);
    });

    it("conflicts on a wrong expectedLastSeq", async () => {
      expect(await code(store.append(owner, "r1", 3, [started()]))).toBe("EVENT_SEQ_CONFLICT");
    });

    it("pages with afterSeq and limit", async () => {
      await store.append(owner, "r1", 0, [started(), scheduled("a"), scheduled("b"), scheduled("c")]);
      expect((await store.read(owner, "r1", { afterSeq: 1 })).map((r) => r.seq)).toEqual([2, 3, 4]);
      expect((await store.read(owner, "r1", { afterSeq: 1, limit: 2 })).map((r) => r.seq)).toEqual([2, 3]);
      expect((await store.read(owner, "r1", { limit: 1 })).map((r) => r.seq)).toEqual([1]);
      expect(await store.read(owner, "r1", { afterSeq: 4 })).toEqual([]);
    });

    it("requires RunStarted first and only first", async () => {
      expect(await code(store.append(owner, "r1", 0, [scheduled()]))).toBe("EVENT_INVALID");
      expect(await code(store.append(owner, "r1", 0, [started(), started()]))).toBe("EVENT_INVALID");
      expect(await store.lastSeq(owner, "r1")).toBe(0);
      await store.append(owner, "r1", 0, [started()]);
      expect(await code(store.append(owner, "r1", 1, [started()]))).toBe("EVENT_INVALID");
    });

    it("accepts nothing after RunFinished", async () => {
      await store.append(owner, "r1", 0, [started(), finished()]);
      expect(await code(store.append(owner, "r1", 2, [scheduled()]))).toBe("EVENT_RUN_FINISHED");
      expect(await code(store.append(owner, "r1", 0, [started(), finished(), scheduled()]))).not.toBeUndefined();
      await fixture.createRun(owner, "r2");
      expect(await code(store.append(owner, "r2", 0, [started(), finished(), scheduled()]))).toBe(
        "EVENT_RUN_FINISHED",
      );
      expect(await store.lastSeq(owner, "r2")).toBe(0);
    });

    it("reopens a failed run only with RunReopened and its action in the same append", async () => {
      await store.append(owner, "r1", 0, [started(), finishedFailed()]);
      expect(await code(store.append(owner, "r1", 2, [scheduled()]))).toBe("EVENT_RUN_FINISHED");
      expect(await code(store.append(owner, "r1", 2, [ev({ type: "RunReopened", reason: "retry" })]))).toBe(
        "EVENT_RUN_FINISHED",
      );
      expect(
        await code(
          store.append(owner, "r1", 2, [
            ev({ type: "RunReopened", reason: "retry" }),
            ev({ type: "ResumeRequested", stageInstanceId: "a", attempt: 1 }),
          ]),
        ),
      ).toBe("EVENT_RUN_FINISHED");
      expect(
        await store.append(owner, "r1", 2, [
          ev({ type: "RunReopened", reason: "retry" }),
          ev({ type: "RetryRequested", stageInstanceId: "a", requestedBy: "operator" }),
        ]),
      ).toEqual({ lastSeq: 4 });

      await fixture.createRun(owner, "r-recover");
      await store.append(owner, "r-recover", 0, [started(), finishedFailed()]);
      expect(
        await store.append(owner, "r-recover", 2, [
          ev({ type: "RunReopened", reason: "recover" }),
          ev({ type: "RecoveryDecided", stageInstanceId: "a", action: "retry", guidance: "look again" }),
        ]),
      ).toEqual({ lastSeq: 4 });

      await fixture.createRun(owner, "r-resume");
      await store.append(owner, "r-resume", 0, [started(), finishedFailed()]);
      expect(
        await store.append(owner, "r-resume", 2, [
          ev({ type: "RunReopened", reason: "resume" }),
          ev({ type: "ResumeRequested", stageInstanceId: "a", attempt: 1 }),
        ]),
      ).toEqual({ lastSeq: 4 });

      await fixture.createRun(owner, "r-ok");
      await store.append(owner, "r-ok", 0, [started(), finished()]);
      expect(
        await code(
          store.append(owner, "r-ok", 2, [
            ev({ type: "RunReopened", reason: "retry" }),
            ev({ type: "RetryRequested", stageInstanceId: "a", requestedBy: "operator" }),
          ]),
        ),
      ).toBe("EVENT_RUN_FINISHED");

      await fixture.createRun(owner, "r-cancel");
      await store.append(owner, "r-cancel", 0, [started(), finishedCancelled()]);
      expect(
        await code(
          store.append(owner, "r-cancel", 2, [
            ev({ type: "RunReopened", reason: "resume" }),
            ev({ type: "ResumeRequested", stageInstanceId: "a", attempt: 1 }),
          ]),
        ),
      ).toBe("EVENT_RUN_FINISHED");

      await fixture.createRun(owner, "r-same");
      expect(
        await code(
          store.append(owner, "r-same", 0, [
            started(),
            finishedFailed(),
            ev({ type: "RunReopened", reason: "retry" }),
          ]),
        ),
      ).toBe("EVENT_RUN_FINISHED");
      expect(await store.lastSeq(owner, "r-same")).toBe(0);
      expect(
        await store.append(owner, "r-same", 0, [
          started(),
          finishedFailed(),
          ev({ type: "RunReopened", reason: "retry" }),
          ev({ type: "RetryRequested", stageInstanceId: "a", requestedBy: "api" }),
        ]),
      ).toEqual({ lastSeq: 4 });
    });

    it("hides a run from another owner and from unknown ids", async () => {
      const other = ownerScope("someone-else");
      await store.append(owner, "r1", 0, [started()]);
      expect(await code(store.read(other, "r1"))).toBe("EVENT_RUN_NOT_FOUND");
      expect(await code(store.lastSeq(other, "r1"))).toBe("EVENT_RUN_NOT_FOUND");
      expect(await code(store.append(other, "r1", 1, [scheduled()]))).toBe("EVENT_RUN_NOT_FOUND");
      expect(await code(store.read(owner, "missing"))).toBe("EVENT_RUN_NOT_FOUND");
      expect(await code(store.append(owner, "missing", 0, [started()]))).toBe("EVENT_RUN_NOT_FOUND");
    });

    it("never puts payload values in an error message", async () => {
      const secret = "sk-very-secret-payload-value";
      const probes: Array<Promise<unknown>> = [
        store.append(owner, "r1", 0, [ev({ type: "AttemptFailed", stageInstanceId: secret, attempt: 0, reason: secret })]),
        store.append(owner, "r1", 0, [ev({ type: "AttemptFailed", stageInstanceId: secret, attempt: 1, reason: secret })]),
        store.append(owner, "r1", 5, [ev({ type: "AttemptFailed", stageInstanceId: secret, attempt: 1, reason: secret })]),
      ];
      for (const probe of probes) {
        try {
          await probe;
        } catch (error) {
          expect((error as Error).message).not.toContain(secret);
          expect((error as Error).message).toContain("r1");
        }
      }
    });
  });
}
