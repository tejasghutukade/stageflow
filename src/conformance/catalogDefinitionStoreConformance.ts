import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CatalogDefinitionStore } from "../catalog/definitionStore.js";
import { catalogPath, type CatalogPath } from "../config/catalogSource.js";
import { ownerScope } from "../owner/ownerScope.js";

export type CatalogDefinitionStoreFixture = {
  store: CatalogDefinitionStore;
  dispose?: () => Promise<void> | void;
};

const ALICE = ownerScope("conformance-alice");
const BOB = ownerScope("conformance-bob");
const PROJECT = "project-a";
const ELSEWHERE = "project-b";
const PIPELINE = catalogPath("pipelines/p.pipeline.yaml");
const TASK = catalogPath("tasks/t.task.yaml");

/** The contract a `CatalogDefinitionStore` keeps: catalog files per owner and project. */
export function defineCatalogDefinitionStoreConformance(
  name: string,
  makeStore: () => CatalogDefinitionStoreFixture | Promise<CatalogDefinitionStoreFixture>,
): void {
  describe(`CatalogDefinitionStore conformance: ${name}`, () => {
    let fixture: CatalogDefinitionStoreFixture;
    let store: CatalogDefinitionStore;

    beforeEach(async () => {
      fixture = await makeStore();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("puts, reads, lists and deletes a file", async () => {
      expect(await store.getFile(ALICE, PROJECT, PIPELINE)).toBeUndefined();
      expect(await store.listFiles(ALICE, PROJECT)).toEqual([]);
      await store.putFile(ALICE, PROJECT, PIPELINE, "id: p\n");
      expect(await store.getFile(ALICE, PROJECT, PIPELINE)).toBe("id: p\n");
      await store.putFile(ALICE, PROJECT, TASK, "id: t\ngoal: g\n");
      expect(await store.listFiles(ALICE, PROJECT)).toEqual([PIPELINE, TASK]);
      await store.putFile(ALICE, PROJECT, PIPELINE, "id: p\n# edited\n");
      expect(await store.getFile(ALICE, PROJECT, PIPELINE)).toBe("id: p\n# edited\n");
      expect(await store.deleteFile(ALICE, PROJECT, PIPELINE)).toBe(true);
      expect(await store.deleteFile(ALICE, PROJECT, PIPELINE)).toBe(false);
      expect(await store.getFile(ALICE, PROJECT, PIPELINE)).toBeUndefined();
      expect(await store.listFiles(ALICE, PROJECT)).toEqual([TASK]);
    });

    it("keeps each owner's files to that owner, and each project's to that project", async () => {
      await store.putFile(ALICE, PROJECT, PIPELINE, "alice");
      await store.putFile(BOB, PROJECT, PIPELINE, "bob");
      await store.putFile(ALICE, ELSEWHERE, PIPELINE, "elsewhere");
      expect(await store.getFile(ALICE, PROJECT, PIPELINE)).toBe("alice");
      expect(await store.getFile(BOB, PROJECT, PIPELINE)).toBe("bob");
      expect(await store.getFile(ALICE, ELSEWHERE, PIPELINE)).toBe("elsewhere");
      expect(await store.getFile(BOB, ELSEWHERE, PIPELINE)).toBeUndefined();
      expect(await store.listFiles(BOB, ELSEWHERE)).toEqual([]);
      expect(await store.deleteFile(BOB, PROJECT, TASK)).toBe(false);
      expect(await store.getFile(ALICE, PROJECT, PIPELINE)).toBe("alice");
    });

    it("lists paths sorted and keeps text byte for byte", async () => {
      const text = "id: p\r\n# ünï 🚀\n\n";
      await store.putFile(ALICE, PROJECT, catalogPath("z.yaml"), text);
      await store.putFile(ALICE, PROJECT, catalogPath("a/b.yaml"), "");
      await store.putFile(ALICE, PROJECT, catalogPath("B.yaml"), "upper");
      await store.putFile(ALICE, PROJECT, catalogPath("b.yaml"), "lower");
      expect(await store.listFiles(ALICE, PROJECT)).toEqual(["B.yaml", "a/b.yaml", "b.yaml", "z.yaml"]);
      expect(await store.getFile(ALICE, PROJECT, catalogPath("z.yaml"))).toBe(text);
      expect(await store.getFile(ALICE, PROJECT, catalogPath("a/b.yaml"))).toBe("");
      expect(await store.getFile(ALICE, PROJECT, catalogPath("B.yaml"))).toBe("upper");
    });

    it("keeps a 5 MB dataset byte for byte", async () => {
      const dataset = catalogPath("datasets/big.dataset.jsonl");
      const line = `${JSON.stringify({ id: "case", input: { text: "ünï 🚀 ".repeat(100) } })}\n`;
      const text = line.repeat(Math.ceil((5 * 1024 * 1024) / Buffer.byteLength(line, "utf8")));
      await store.putFile(ALICE, PROJECT, dataset, text);
      // Compared as a boolean: a failed string match would print both texts.
      expect((await store.getFile(ALICE, PROJECT, dataset)) === text).toBe(true);
      expect(await store.listFiles(ALICE, PROJECT)).toEqual([dataset]);
      await store.putFile(ALICE, PROJECT, dataset, line);
      expect(await store.getFile(ALICE, PROJECT, dataset)).toBe(line);
    });

    it("refuses a path outside the project", async () => {
      for (const bad of ["../x.yaml", "/x.yaml", "a/../../x.yaml", ""]) {
        await expect(store.putFile(ALICE, PROJECT, bad as CatalogPath, "x")).rejects.toThrow();
      }
      expect(await store.listFiles(ALICE, PROJECT)).toEqual([]);
    });
  });
}
