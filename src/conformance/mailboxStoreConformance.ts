import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MailboxStoreError, type MailboxStore } from "../email/mailboxStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type MailboxStoreFixture = {
  store: MailboxStore;
  owner: OwnerScope;
  /** A second owner of the same store. */
  otherOwner: OwnerScope;
  /** Two scopes the store accepts (project roots). */
  scope: string;
  otherScope: string;
  dispose?: () => Promise<void>;
};

async function expectConflict(run: Promise<unknown>): Promise<void> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(MailboxStoreError);
    expect((error as MailboxStoreError).code).toBe("MAILBOX_CONFLICT");
    return;
  }
  throw new Error("expected a conflict");
}

export function defineMailboxStoreConformance(
  name: string,
  makeStore: () => MailboxStoreFixture | Promise<MailboxStoreFixture>,
): void {
  describe(`MailboxStore conformance: ${name}`, () => {
    let fixture: MailboxStoreFixture;
    let store: MailboxStore;
    let owner: OwnerScope;
    let scope: string;

    beforeEach(async () => {
      fixture = await makeStore();
      ({ store, owner, scope } = fixture);
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("answers undefined before anything is saved, then keeps the text exactly", async () => {
      expect(await store.get(owner, scope)).toBeUndefined();
      const text = '{"note":"é 漢 \u{1F600}"}';
      await store.put(owner, scope, text, { expected: undefined });
      expect(await store.get(owner, scope)).toBe(text);
    });

    it("refuses a write made from a text that is no longer the saved one", async () => {
      await store.put(owner, scope, "1", { expected: undefined });
      await expectConflict(store.put(owner, scope, "2", { expected: undefined }));
      await store.put(owner, scope, "2", { expected: "1" });
      await expectConflict(store.put(owner, scope, "3", { expected: "1" }));
      expect(await store.get(owner, scope)).toBe("2");
    });

    it("lets one of four writes made from the same text win", async () => {
      await store.put(owner, scope, "0", { expected: undefined });
      const results = await Promise.allSettled(["1", "2", "3", "4"].map((text) => store.put(owner, scope, text, { expected: "0" })));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    });

    it("keeps owners and scopes apart", async () => {
      await store.put(owner, scope, "mine", { expected: undefined });
      expect(await store.get(fixture.otherOwner, scope)).toBeUndefined();
      expect(await store.get(owner, fixture.otherScope)).toBeUndefined();
      await store.put(fixture.otherOwner, scope, "theirs", { expected: undefined });
      await store.put(owner, fixture.otherScope, "elsewhere", { expected: undefined });
      expect(await store.get(owner, scope)).toBe("mine");
    });
  });
}
