import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DraftKind, DraftStorePort } from "../drafts/draftStore.js";
import { ownerScope } from "../owner/ownerScope.js";

export type DraftStoreFixture = { store: DraftStorePort; dispose?: () => Promise<void> };

const ALICE = ownerScope("conformance-alice");
const BOB = ownerScope("conformance-bob");
const KINDS: readonly DraftKind[] = [
  "author_session",
  "workshop_session",
  "workshop_build",
  "workshop_autosave",
  "guide_thread",
  "preference",
];
const ID = "3f8c2a1e-0000-4000-8000-000000000001";

/** The contract a `DraftStorePort` keeps: JSON records per owner and kind, saved whole, read back as saved. */
export function defineDraftStoreConformance(name: string, makeStore: () => DraftStoreFixture | Promise<DraftStoreFixture>): void {
  describe(`DraftStorePort conformance: ${name}`, () => {
    let fixture: DraftStoreFixture;
    let store: DraftStorePort;

    beforeEach(async () => {
      fixture = await makeStore();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    it.each(KINDS)("reads back a saved %s whole, and replaces it on the next save", async (kind) => {
      expect(await store.get(ALICE, kind, ID)).toBeUndefined();
      expect(await store.list(ALICE, kind)).toEqual([]);
      const saved = { version: 1, id: ID, messages: [{ role: "user", text: "Make it brief.\nPlease." }], model: null };
      await store.put(ALICE, kind, ID, saved);
      expect(await store.get(ALICE, kind, ID)).toEqual(saved);
      const changed = { ...saved, messages: [] };
      await store.put(ALICE, kind, ID, changed);
      expect(await store.get(ALICE, kind, ID)).toEqual(changed);
      expect(await store.list(ALICE, kind)).toEqual([changed]);
    });

    it.each(KINDS)("keeps each owner's %s to that owner", async (kind) => {
      await store.put(ALICE, kind, ID, { of: "alice" });
      expect(await store.get(BOB, kind, ID)).toBeUndefined();
      expect(await store.list(BOB, kind)).toEqual([]);
      expect(await store.delete(BOB, kind, ID)).toBe(false);
      await store.put(BOB, kind, ID, { of: "bob" });
      expect(await store.get(ALICE, kind, ID)).toEqual({ of: "alice" });
      expect(await store.list(BOB, kind)).toEqual([{ of: "bob" }]);
    });

    it("keeps kinds apart", async () => {
      await store.put(ALICE, "workshop_session", ID, { of: "workshop" });
      expect(await store.get(ALICE, "guide_thread", ID)).toBeUndefined();
      expect(await store.list(ALICE, "guide_thread")).toEqual([]);
      expect(await store.delete(ALICE, "guide_thread", ID)).toBe(false);
      expect(await store.get(ALICE, "workshop_session", ID)).toEqual({ of: "workshop" });
    });

    it("keeps an autosave whose id is a path", async () => {
      const key = "workshop/My flow/my-flow.pipeline.yaml";
      await store.put(ALICE, "workshop_autosave", key, { key });
      expect(await store.get(ALICE, "workshop_autosave", key)).toEqual({ key });
      expect(await store.delete(ALICE, "workshop_autosave", key)).toBe(true);
      expect(await store.get(ALICE, "workshop_autosave", key)).toBeUndefined();
    });

    it("removes a record, and answers false for one it does not have", async () => {
      await store.put(ALICE, "workshop_build", ID, { of: "alice" });
      expect(await store.delete(ALICE, "workshop_build", ID)).toBe(true);
      expect(await store.get(ALICE, "workshop_build", ID)).toBeUndefined();
      expect(await store.delete(ALICE, "workshop_build", ID)).toBe(false);
      expect(await store.list(ALICE, "workshop_build")).toEqual([]);
    });

    it("does not let a caller change a stored record through a returned copy", async () => {
      await store.put(ALICE, "guide_thread", ID, { messages: ["kept"] });
      const read = (await store.get(ALICE, "guide_thread", ID))!;
      (read.messages as string[]).push("changed");
      expect(await store.get(ALICE, "guide_thread", ID)).toEqual({ messages: ["kept"] });
    });
  });
}
