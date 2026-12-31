import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostConfigStoreError, type HostConfigKey, type HostConfigStore } from "../config/hostConfigStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type HostConfigStoreFixture = {
  store: HostConfigStore;
  owner: OwnerScope;
  /** A second owner of the same store. */
  otherOwner: OwnerScope;
  /** A project key the store accepts in `email-accounts:<project key>`. */
  projectKey: string;
  dispose?: () => Promise<void>;
};

async function expectConflict(run: Promise<unknown>): Promise<void> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(HostConfigStoreError);
    expect((error as HostConfigStoreError).code).toBe("HOST_CONFIG_CONFLICT");
    return;
  }
  throw new Error("expected a conflict");
}

export function defineHostConfigStoreConformance(
  name: string,
  makeStore: () => HostConfigStoreFixture | Promise<HostConfigStoreFixture>,
): void {
  describe(`HostConfigStore conformance: ${name}`, () => {
    let fixture: HostConfigStoreFixture;
    let store: HostConfigStore;
    let owner: OwnerScope;
    let other: OwnerScope;
    let keys: HostConfigKey[];

    beforeEach(async () => {
      fixture = await makeStore();
      ({ store, owner, otherOwner: other } = fixture);
      keys = ["connections", "a2a", "mcp", `email-accounts:${fixture.projectKey}`];
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("answers undefined for every key that was never saved", async () => {
      for (const key of keys) expect(await store.get(owner, key)).toBeUndefined();
    });

    it("keeps each key's text exactly, apart from the others", async () => {
      for (const key of keys) await store.put(owner, key, `${key}:\n  note: "é 漢 \u{1F600}"\r\n\n`, { expected: undefined });
      for (const key of keys) expect(await store.get(owner, key)).toBe(`${key}:\n  note: "é 漢 \u{1F600}"\r\n\n`);
    });

    it("keeps an empty text and a text of 256 KB", async () => {
      await store.put(owner, "connections", "", { expected: undefined });
      expect(await store.get(owner, "connections")).toBe("");
      const large = "a".repeat(262_144);
      await store.put(owner, "connections", large, { expected: "" });
      expect(await store.get(owner, "connections")).toBe(large);
    });

    it("replaces a text the caller read", async () => {
      await store.put(owner, "a2a", "one", { expected: undefined });
      await store.put(owner, "a2a", "two", { expected: "one" });
      expect(await store.get(owner, "a2a")).toBe("two");
    });

    it("refuses a put over a text that changed, appeared or went away, and changes nothing", async () => {
      await store.put(owner, "mcp", "one", { expected: undefined });
      await expectConflict(store.put(owner, "mcp", "two", { expected: undefined }));
      await expectConflict(store.put(owner, "mcp", "two", { expected: "stale" }));
      expect(await store.get(owner, "mcp")).toBe("one");
      await expectConflict(store.put(owner, "a2a", "two", { expected: "one" }));
      expect(await store.get(owner, "a2a")).toBeUndefined();
    });

    it("lets one of several writers that read the same text through", async () => {
      await store.put(owner, "connections", "start", { expected: undefined });
      const writes = await Promise.allSettled(
        ["a", "b", "c", "d"].map((text) => store.put(owner, "connections", text, { expected: "start" })),
      );
      expect(writes.filter((write) => write.status === "fulfilled")).toHaveLength(1);
      const kept = ["a", "b", "c", "d"][writes.findIndex((write) => write.status === "fulfilled")];
      expect(await store.get(owner, "connections")).toBe(kept);
    });

    it("deletes one key, and a missing key without failing", async () => {
      await store.delete(owner, "mcp");
      for (const key of keys) await store.put(owner, key, key, { expected: undefined });
      await store.delete(owner, "mcp");
      expect(await store.get(owner, "mcp")).toBeUndefined();
      for (const key of keys.filter((key) => key !== "mcp")) expect(await store.get(owner, key)).toBe(key);
      await store.put(owner, "mcp", "again", { expected: undefined });
      expect(await store.get(owner, "mcp")).toBe("again");
    });

    it("keeps each owner's texts apart", async () => {
      for (const key of keys) {
        await store.put(owner, key, "mine", { expected: undefined });
        expect(await store.get(other, key)).toBeUndefined();
        await store.put(other, key, "theirs", { expected: undefined });
        expect(await store.get(owner, key)).toBe("mine");
        await store.delete(other, key);
        expect(await store.get(owner, key)).toBe("mine");
      }
    });
  });
}
