import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  SendLedgerStoreError,
  type SendKey,
  type SendKind,
  type SendLedgerStore,
  type SendReservation,
} from "../sends/sendLedgerStore.js";

export type SendLedgerStoreFixture = {
  store: SendLedgerStore;
  owner: OwnerScope;
  /** A second owner of the same store. */
  otherOwner: OwnerScope;
  /** Two scopes the store accepts (project roots). */
  scope: string;
  otherScope: string;
  dispose?: () => Promise<void>;
};

const NOW = "2026-06-01T00:00:00.000Z";
const OLD = "2026-01-01T00:00:00.000Z";
const CUTOFF = "2026-03-01T00:00:00.000Z";

const reservation = (n: number, createdAt = NOW): SendReservation => ({
  operationId: `op-${n}`,
  hash: `hash-${n}`,
  reservedBy: `writer-${n}`,
  createdAt,
});

export function defineSendLedgerStoreConformance(
  name: string,
  makeStore: () => SendLedgerStoreFixture | Promise<SendLedgerStoreFixture>,
): void {
  describe(`SendLedgerStore conformance: ${name}`, () => {
    let fixture: SendLedgerStoreFixture;
    let store: SendLedgerStore;
    let owner: OwnerScope;
    const key = (operationKey: string, kind: SendKind = "channel", accountId = "acct", scope = fixture.scope): SendKey => ({
      kind,
      scope,
      accountId,
      operationKey,
    });

    beforeEach(async () => {
      fixture = await makeStore();
      ({ store, owner } = fixture);
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    for (const kind of ["channel", "email"] as const) {
      it(`inserts a pending ${kind} record once and then answers it, with who reserved it and when`, async () => {
        expect(await store.reserve(owner, key("k", kind), reservation(1))).toEqual({ reserved: true });
        const again = await store.reserve(owner, key("k", kind), reservation(2));
        expect(again).toMatchObject({
          reserved: false,
          record: {
            operationId: "op-1",
            accountId: "acct",
            operationKey: "k",
            hash: "hash-1",
            state: "pending",
            reservedBy: "writer-1",
            createdAt: NOW,
          },
        });
      });
    }

    it("lets exactly one of four reserve calls at once reserve", async () => {
      const answers = await Promise.all([1, 2, 3, 4].map((n) => store.reserve(owner, key("k"), reservation(n))));
      expect(answers.filter((answer) => answer.reserved)).toHaveLength(1);
      const records = await store.list(owner, { kind: "channel", scope: fixture.scope });
      expect(records).toHaveLength(1);
      for (const answer of answers) if (!answer.reserved) expect(answer.record.operationId).toBe(records[0]!.operationId);
    });

    it("keeps owners, kinds, scopes and accounts apart", async () => {
      await store.reserve(owner, key("k"), reservation(1));
      for (const [who, of] of [
        [fixture.otherOwner, key("k")],
        [owner, key("k", "email")],
        [owner, key("k", "channel", "other")],
        [owner, key("k", "channel", "acct", fixture.otherScope)],
      ] as const) {
        expect(await store.reserve(who, of, reservation(2))).toEqual({ reserved: true });
      }
      expect((await store.list(owner, { kind: "channel", scope: fixture.scope })).map((r) => r.accountId).sort()).toEqual(["acct", "other"]);
      expect(await store.list(owner, { kind: "email", scope: fixture.scope })).toHaveLength(1);
      expect((await store.list(fixture.otherOwner, { kind: "channel", scope: fixture.scope })).map((r) => r.operationId)).toEqual(["op-2"]);
    });

    it("records an outcome, and replaces it with a later one", async () => {
      const of = key("k", "email");
      await store.reserve(owner, of, reservation(1));
      const receipt = { operationId: "op-1", sentCopy: { state: "pending" } };
      await store.settle(owner, of, "op-1", { state: "submitted", receipt });
      receipt.sentCopy.state = "changed by the caller";
      const [first] = await store.list(owner, of);
      expect(first).toMatchObject({ state: "submitted", receipt: { sentCopy: { state: "pending" } } });
      (first!.receipt as { operationId: string }).operationId = "changed by the reader";
      expect((await store.list(owner, of))[0]).toMatchObject({ receipt: { operationId: "op-1" } });

      await store.settle(owner, of, "op-1", { state: "failed", error: { code: "EMAIL_AUTH_FAILED", retryable: false } });
      const [second] = await store.list(owner, of);
      expect(second).toMatchObject({ state: "failed", hash: "hash-1", error: { code: "EMAIL_AUTH_FAILED", retryable: false } });
      expect(second!.receipt).toBeUndefined();
    });

    it("refuses to settle what was not reserved under that operation id", async () => {
      await store.reserve(owner, key("k"), reservation(1));
      for (const [of, id] of [[key("k"), "op-9"], [key("missing"), "op-1"]] as const) {
        await expect(store.settle(owner, of, id, { state: "submitted", receipt: {} })).rejects.toBeInstanceOf(SendLedgerStoreError);
      }
      expect((await store.list(owner, key("k"))).map((r) => r.state)).toEqual(["pending"]);
    });

    it("prunes finished records older than the cutoff and never an unresolved one", async () => {
      const add = async (operationKey: string, createdAt: string, outcome?: Parameters<SendLedgerStore["settle"]>[3]) => {
        const of = key(operationKey, "email");
        await store.reserve(owner, of, { ...reservation(1, createdAt), operationId: operationKey });
        if (outcome) await store.settle(owner, of, operationKey, outcome);
      };
      // Reserved first: a store may drop old finished records itself as it reserves.
      await add("new-done", NOW, { state: "submitted", receipt: {} });
      await add("old-pending", OLD);
      await add("old-unknown", OLD, { state: "unknown", error: { code: "X", retryable: false } });
      await add("old-copy-pending", OLD, { state: "submitted", receipt: { sentCopy: { state: "pending" } } });
      await add("old-copy-unknown", OLD, { state: "submitted", receipt: { sentCopy: { state: "unknown" } } });
      await add("old-failed", OLD, { state: "failed", error: { code: "X", retryable: false } });
      await add("old-done", OLD, { state: "submitted", receipt: { sentCopy: { state: "completed" } } });
      await store.prune(owner, { kind: "email", scope: fixture.scope }, CUTOFF);
      expect((await store.list(owner, { kind: "email", scope: fixture.scope })).map((r) => r.operationKey).sort()).toEqual(
        ["new-done", "old-copy-pending", "old-copy-unknown", "old-pending", "old-unknown"],
      );
    });

    it("settles and prunes within one owner, kind and scope", async () => {
      const ledgers = () =>
        [
          [owner, key("k")],
          [fixture.otherOwner, key("k")],
          [owner, key("k", "email")],
          [owner, key("k", "channel", "acct", fixture.otherScope)],
        ] as const;
      const states = async () =>
        Promise.all(ledgers().map(async ([who, of]) => (await store.list(who, of)).map((r) => r.state)));
      // One operation id everywhere, so a store cannot tell the records apart by it.
      for (const [who, of] of ledgers()) await store.reserve(who, of, reservation(1, OLD));

      await store.settle(owner, key("k"), "op-1", { state: "submitted", receipt: {} });
      expect(await states()).toEqual([["submitted"], ["pending"], ["pending"], ["pending"]]);

      for (const [who, of] of ledgers()) await store.settle(who, of, "op-1", { state: "submitted", receipt: {} });
      await store.prune(owner, { kind: "channel", scope: fixture.scope }, CUTOFF);
      expect(await states()).toEqual([[], ["submitted"], ["submitted"], ["submitted"]]);
    });

    it("answers an old finished record rather than reserving its key again", async () => {
      await store.reserve(owner, key("k"), reservation(1, OLD));
      await store.settle(owner, key("k"), "op-1", { state: "submitted", receipt: { providerMessageId: "m" } });
      expect(await store.reserve(owner, key("k"), reservation(2))).toMatchObject({ reserved: false, record: { operationId: "op-1" } });
    });
  });
}
