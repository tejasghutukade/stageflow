import { beforeEach, describe, expect, it } from "vitest";
import type { IdentitySettings, IdentitySettingsStore } from "../identity/runtime.js";
import { ownerScope } from "../owner/ownerScope.js";

const ALICE = ownerScope("conformance-alice");
const BOB = ownerScope("conformance-bob");

const settings = (enabled: boolean): IdentitySettings => ({
  version: 1,
  enabled,
  engine: { kind: "cerbos", endpoint: "https://cerbos.example.test" },
  orders: { endpoint: "https://orders.example.test", audience: "orders" },
});

/** The contract an `IdentitySettingsStore` keeps: one settings document per owner, read back as saved. */
export function defineIdentitySettingsStoreConformance(name: string, create: () => IdentitySettingsStore | Promise<IdentitySettingsStore>): void {
  describe(`IdentitySettingsStore conformance: ${name}`, () => {
    let store: IdentitySettingsStore;
    beforeEach(async () => {
      store = await create();
    });

    it("has no settings for an owner that saved none", async () => {
      expect(await store.get(ALICE)).toBeUndefined();
    });

    it("reads back what an owner saved, and replaces it on the next save", async () => {
      await store.put(ALICE, settings(true));
      expect(await store.get(ALICE)).toEqual(settings(true));
      await store.put(ALICE, { version: 1, enabled: false, engine: { kind: "scope" } });
      expect(await store.get(ALICE)).toEqual({ version: 1, enabled: false, engine: { kind: "scope" } });
    });

    it("keeps each owner's settings to that owner", async () => {
      await store.put(ALICE, settings(true));
      expect(await store.get(BOB)).toBeUndefined();
      await store.put(BOB, settings(false));
      expect((await store.get(ALICE))?.enabled).toBe(true);
      expect((await store.get(BOB))?.enabled).toBe(false);
    });

    it("does not let a caller change saved settings through a returned copy", async () => {
      await store.put(ALICE, settings(true));
      const read = (await store.get(ALICE))!;
      read.enabled = false;
      expect((await store.get(ALICE))?.enabled).toBe(true);
    });
  });
}
