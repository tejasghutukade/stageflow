import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthorSessionRecord, AuthorSessionStorePort } from "../agents/authorSessionStore.js";
import { ownerScope } from "../owner/ownerScope.js";

export type AuthorSessionStoreFixture = { store: AuthorSessionStorePort; dispose?: () => Promise<void> };

const ALICE = ownerScope("conformance-alice");
const BOB = ownerScope("conformance-bob");

function record(id: string, name: string): AuthorSessionRecord {
  return {
    version: 1,
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    draft: { name },
    transcript: [{ id: `${id}-m1`, role: "user", text: "Make it brief.", createdAt: "2026-01-01T00:00:00.000Z" }],
    model: "provider/model",
  };
}

/** The contract an `AuthorSessionStorePort` keeps: sessions per owner, saved whole, read back as saved. */
export function defineAuthorSessionStoreConformance(name: string, makeStore: () => AuthorSessionStoreFixture | Promise<AuthorSessionStoreFixture>): void {
  describe(`AuthorSessionStorePort conformance: ${name}`, () => {
    let fixture: AuthorSessionStoreFixture;
    let store: AuthorSessionStorePort;

    beforeEach(async () => {
      fixture = await makeStore();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("reads back a saved session whole, and replaces it on the next save", async () => {
      const saved = record("3f8c2a1e-0000-4000-8000-000000000001", "Scout");
      await store.put(ALICE, saved);
      expect(await store.get(ALICE, saved.id)).toEqual(saved);
      const changed = { ...saved, draft: { name: "Scout 2" }, updatedAt: "2026-01-02T00:00:00.000Z" };
      await store.put(ALICE, changed);
      expect(await store.get(ALICE, saved.id)).toEqual(changed);
      expect(await store.list(ALICE)).toEqual([changed]);
    });

    it("keeps each owner's sessions to that owner", async () => {
      const id = "3f8c2a1e-0000-4000-8000-000000000002";
      await store.put(ALICE, record(id, "Alice's"));
      expect(await store.get(BOB, id)).toBeUndefined();
      expect(await store.list(BOB)).toEqual([]);
      expect(await store.delete(BOB, id)).toBe(false);
      await store.put(BOB, record(id, "Bob's"));
      expect((await store.get(ALICE, id))?.draft).toEqual({ name: "Alice's" });
      expect((await store.get(BOB, id))?.draft).toEqual({ name: "Bob's" });
    });

    it("removes a session, and answers false for one it does not have", async () => {
      const id = "3f8c2a1e-0000-4000-8000-000000000003";
      await store.put(ALICE, record(id, "Gone"));
      expect(await store.delete(ALICE, id)).toBe(true);
      expect(await store.get(ALICE, id)).toBeUndefined();
      expect(await store.delete(ALICE, id)).toBe(false);
      expect(await store.list(ALICE)).toEqual([]);
    });

    it("does not let a caller change a stored session through a returned copy", async () => {
      const id = "3f8c2a1e-0000-4000-8000-000000000004";
      await store.put(ALICE, record(id, "Kept"));
      const read = (await store.get(ALICE, id))!;
      read.draft.name = "Changed";
      read.transcript.push({ id: "x", role: "assistant", text: "x", createdAt: "2026-01-01T00:00:00.000Z" });
      expect((await store.get(ALICE, id))?.draft).toEqual({ name: "Kept" });
      expect((await store.get(ALICE, id))?.transcript).toHaveLength(1);
    });
  });
}
