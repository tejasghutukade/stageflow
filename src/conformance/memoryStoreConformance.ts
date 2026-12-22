import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryStorePort } from "../memory/store.js";
import { ownerScope } from "../owner/ownerScope.js";

export type MemoryStoreFixture = { store: MemoryStorePort; dispose?: () => Promise<void> };

const ALICE = ownerScope("conformance-alice");
const BOB = ownerScope("conformance-bob");

const byKey = <T extends { key: string }>(cards: T[]) => [...cards].sort((a, b) => a.key.localeCompare(b.key));
const byId = <T extends { id: string }>(memories: T[]) => [...memories].sort((a, b) => a.id.localeCompare(b.id));

/**
 * The contract a `MemoryStorePort` keeps: memories per owner, each with a cover and cards, and the text each write
 * replaced kept as `previous`. Ids, sizes and the card limit are checked by Core before a call reaches the store.
 */
export function defineMemoryStoreConformance(name: string, makeStore: () => MemoryStoreFixture | Promise<MemoryStoreFixture>): void {
  describe(`MemoryStorePort conformance: ${name}`, () => {
    let fixture: MemoryStoreFixture;
    let store: MemoryStorePort;

    beforeEach(async () => {
      fixture = await makeStore();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("creates a memory with an empty cover and no cards, once", async () => {
      expect(await store.get(ALICE, "notes")).toBeUndefined();
      expect(await store.create(ALICE, { id: "notes", description: "Team notes" })).toBe(true);
      expect(await store.get(ALICE, "notes")).toEqual({ id: "notes", description: "Team notes" });
      expect(await store.readCover(ALICE, "notes")).toEqual({ body: "" });
      expect(await store.cards(ALICE, "notes")).toEqual([]);
      expect(await store.create(ALICE, { id: "notes", description: "Again" })).toBe(false);
      expect((await store.get(ALICE, "notes"))?.description).toBe("Team notes");
      await store.create(ALICE, { id: "plans", description: "Plans" });
      expect(byId(await store.list(ALICE))).toEqual([
        { id: "notes", description: "Team notes" },
        { id: "plans", description: "Plans" },
      ]);
    });

    it("replaces the cover and keeps the text it replaced", async () => {
      await store.create(ALICE, { id: "notes", description: "Team notes" });
      await store.writeCover(ALICE, "notes", "first");
      expect(await store.readCover(ALICE, "notes")).toEqual({ body: "first", previous: "" });
      await store.writeCover(ALICE, "notes", "second");
      expect(await store.readCover(ALICE, "notes")).toEqual({ body: "second", previous: "first" });
    });

    it("adds, updates and deletes cards, keeping the text an update replaced", async () => {
      await store.create(ALICE, { id: "notes", description: "Team notes" });
      expect(await store.readCard(ALICE, "notes", "k1")).toBeUndefined();
      expect(await store.putCard(ALICE, "notes", "k1", "one", "update")).toBe(false);
      expect(await store.putCard(ALICE, "notes", "k1", "one", "create")).toBe(true);
      expect(await store.putCard(ALICE, "notes", "k1", "again", "create")).toBe(false);
      expect(await store.readCard(ALICE, "notes", "k1")).toEqual({ body: "one" });
      expect(await store.putCard(ALICE, "notes", "k1", "one, edited", "update")).toBe(true);
      expect(await store.readCard(ALICE, "notes", "k1")).toEqual({ body: "one, edited", previous: "one" });
      await store.putCard(ALICE, "notes", "a key with spaces / and slashes", "two", "create");
      expect(byKey(await store.cards(ALICE, "notes"))).toEqual([
        { key: "a key with spaces / and slashes", body: "two" },
        { key: "k1", body: "one, edited" },
      ]);

      expect(await store.deleteCard(ALICE, "notes", "k1")).toBe(true);
      expect(await store.deleteCard(ALICE, "notes", "k1")).toBe(false);
      expect(await store.readCard(ALICE, "notes", "k1")).toBeUndefined();
      expect(await store.cards(ALICE, "notes")).toEqual([{ key: "a key with spaces / and slashes", body: "two" }]);
      // A card added again after its delete starts with no previous copy.
      await store.putCard(ALICE, "notes", "k1", "fresh", "create");
      expect(await store.readCard(ALICE, "notes", "k1")).toEqual({ body: "fresh" });
    });

    it("keeps each owner's memories to that owner", async () => {
      await store.create(ALICE, { id: "notes", description: "Alice's" });
      await store.writeCover(ALICE, "notes", "alice cover");
      await store.putCard(ALICE, "notes", "k", "alice card", "create");
      expect(await store.get(BOB, "notes")).toBeUndefined();
      expect(await store.list(BOB)).toEqual([]);

      // Bob may have a memory with the same id; neither sees the other's.
      expect(await store.create(BOB, { id: "notes", description: "Bob's" })).toBe(true);
      expect(await store.readCover(BOB, "notes")).toEqual({ body: "" });
      expect(await store.cards(BOB, "notes")).toEqual([]);
      expect(await store.deleteCard(BOB, "notes", "k")).toBe(false);
      await store.writeCover(BOB, "notes", "bob cover");
      expect((await store.readCover(ALICE, "notes")).body).toBe("alice cover");
      expect((await store.get(ALICE, "notes"))?.description).toBe("Alice's");
      expect(await store.readCard(ALICE, "notes", "k")).toEqual({ body: "alice card" });
    });
  });
}
