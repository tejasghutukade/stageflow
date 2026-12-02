import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compilePipelineRevision, type PipelineRevision, type RevisionSources } from "../../src/catalog/revision.js";
import type { RevisionStore } from "../../src/catalog/revisionStore.js";
import { catalogPath } from "../../src/config/catalogSource.js";
import { createMemoryCatalogSource } from "../../src/config/memoryCatalogSource.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../../src/owner/ownerScope.js";

export type RevisionStoreFixture = {
  store: RevisionStore;
  dispose?: () => Promise<void>;
};

async function compile(prompt: string): Promise<{ revision: PipelineRevision; sources: RevisionSources }> {
  const source = createMemoryCatalogSource({
    "p.pipeline.yaml": "id: p\nmodel: fake/x\nstages:\n  - id: s\n    system_prompt: " + prompt + "\n",
  });
  const outcome = await compilePipelineRevision(source, catalogPath("p.pipeline.yaml"), { requireIo: false });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.issues));
  return outcome.value;
}

export function describeRevisionStoreConformance(
  name: string,
  make: () => RevisionStoreFixture | Promise<RevisionStoreFixture>,
): void {
  describe(`RevisionStore conformance: ${name}`, () => {
    let fixture: RevisionStoreFixture;
    let store: RevisionStore;
    const owner: OwnerScope = LOCAL_OWNER;

    beforeEach(async () => {
      fixture = await make();
      store = fixture.store;
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("round-trips a put and a get", async () => {
      const { revision, sources } = await compile("one");
      await store.putPipelineRevision(owner, revision, sources);
      const read = await store.getPipelineRevision(owner, revision.hash);
      expect(read?.revision).toEqual(revision);
      expect(read?.sources).toEqual(sources);
    });

    it("keeps the first stored body when the same hash is put again", async () => {
      const first = await compile("one");
      await store.putPipelineRevision(owner, first.revision, first.sources);
      const changedBody: PipelineRevision = { ...first.revision, compiled_by: "0.0.0-other" };
      await store.putPipelineRevision(owner, changedBody, { ...first.sources });
      const read = await store.getPipelineRevision(owner, first.revision.hash);
      expect(read?.revision.compiled_by).toBe(first.revision.compiled_by);
    });

    it("returns undefined for another owner and for an unknown hash", async () => {
      const { revision, sources } = await compile("one");
      await store.putPipelineRevision(owner, revision, sources);
      expect(await store.getPipelineRevision(ownerScope("someone-else"), revision.hash)).toBeUndefined();
      expect(await store.getPipelineRevision(owner, "sha256:" + "0".repeat(64))).toBeUndefined();
    });
  });
}
