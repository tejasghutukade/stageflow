import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpGrantStoreError, type McpGrantStore } from "../config/mcpGrantStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type McpGrantStoreFixture = {
  store: McpGrantStore;
  owner: OwnerScope;
  /** A second owner of the same store. */
  otherOwner: OwnerScope;
  dispose?: () => Promise<void>;
};

async function expectConflict(run: Promise<unknown>): Promise<void> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(McpGrantStoreError);
    expect((error as McpGrantStoreError).code).toBe("MCP_GRANT_CONFLICT");
    return;
  }
  throw new Error("expected a conflict");
}

export function defineMcpGrantStoreConformance(
  name: string,
  makeStore: () => McpGrantStoreFixture | Promise<McpGrantStoreFixture>,
): void {
  describe(`McpGrantStore conformance: ${name}`, () => {
    let fixture: McpGrantStoreFixture;
    let store: McpGrantStore;
    let owner: OwnerScope;
    let other: OwnerScope;

    beforeEach(async () => {
      fixture = await makeStore();
      ({ store, owner, otherOwner: other } = fixture);
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("answers undefined for a server that was never saved", async () => {
      expect(await store.get(owner, "remote")).toBeUndefined();
    });

    it("creates a text once", async () => {
      await store.put(owner, "remote", "one", { expected: undefined });
      await expectConflict(store.put(owner, "remote", "two", { expected: undefined }));
      expect(await store.get(owner, "remote")).toBe("one");
    });

    it("refuses a put over a text that changed or never was, and changes nothing", async () => {
      await store.put(owner, "remote", "one", { expected: undefined });
      await expectConflict(store.put(owner, "remote", "two", { expected: "stale" }));
      expect(await store.get(owner, "remote")).toBe("one");
      await expectConflict(store.put(owner, "absent", "two", { expected: "one" }));
      expect(await store.get(owner, "absent")).toBeUndefined();
    });

    it("lets one of several writers that read the same text through", async () => {
      await store.put(owner, "remote", "start", { expected: undefined });
      const texts = ["a", "b", "c", "d"];
      const writes = await Promise.allSettled(texts.map((text) => store.put(owner, "remote", text, { expected: "start" })));
      expect(writes.filter((write) => write.status === "fulfilled")).toHaveLength(1);
      expect(await store.get(owner, "remote")).toBe(texts[writes.findIndex((write) => write.status === "fulfilled")]);
    });

    it("lets one of several first writers through", async () => {
      const writes = await Promise.allSettled(["a", "b", "c"].map((text) => store.put(owner, "remote", text, { expected: undefined })));
      expect(writes.filter((write) => write.status === "fulfilled")).toHaveLength(1);
    });

    it("refuses the old text after a delete", async () => {
      await store.put(owner, "remote", "one", { expected: undefined });
      await store.delete(owner, "remote");
      await expectConflict(store.put(owner, "remote", "two", { expected: "one" }));
      expect(await store.get(owner, "remote")).toBeUndefined();
    });

    it("deletes one server, and a missing one without failing", async () => {
      await store.delete(owner, "remote");
      await store.put(owner, "remote", "one", { expected: undefined });
      await store.put(owner, "second", "two", { expected: undefined });
      await store.delete(owner, "remote");
      await store.delete(owner, "remote");
      expect(await store.get(owner, "remote")).toBeUndefined();
      expect(await store.get(owner, "second")).toBe("two");
    });

    it("keeps each owner's texts apart", async () => {
      await store.put(owner, "remote", "mine", { expected: undefined });
      expect(await store.get(other, "remote")).toBeUndefined();
      await expectConflict(store.put(other, "remote", "theirs", { expected: "mine" }));
      await store.put(other, "remote", "theirs", { expected: undefined });
      expect(await store.get(owner, "remote")).toBe("mine");
      await store.delete(other, "remote");
      expect(await store.get(owner, "remote")).toBe("mine");
    });

    it("keeps server names apart, however they are spelled", async () => {
      const names = ["a", "A", "a.b", "a-b", "a_b"];
      for (const server of names) await store.put(owner, server, server, { expected: undefined });
      for (const server of names) expect(await store.get(owner, server)).toBe(server);
    });

    it("keeps a text of 32 KB exactly", async () => {
      const text = `{"v":1,"ct":"${"Ab+/=".repeat(6554)}"}`;
      await store.put(owner, "remote", text, { expected: undefined });
      expect(await store.get(owner, "remote")).toBe(text);
    });
  });
}
