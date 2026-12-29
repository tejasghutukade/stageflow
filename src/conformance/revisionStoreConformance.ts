import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compilePipelineRevision, type PipelineRevision, type RevisionSources } from "../catalog/revision.js";
import { CatalogChannelError, type ChannelTarget, type RevisionStore } from "../catalog/revisionStore.js";
import { catalogPath } from "../config/catalogSource.js";
import { createMemoryCatalogSource } from "../config/memoryCatalogSource.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../owner/ownerScope.js";

export type RevisionStoreFixture = {
  store: RevisionStore;
  /** Store agent revision `revision` so a channel can point at it. */
  seedAgentRevision: (owner: OwnerScope, projectKey: string, agentId: string, revision: number) => Promise<void>;
  dispose?: () => Promise<void>;
};

async function expectChannelError(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(CatalogChannelError);
  expect((error as CatalogChannelError).code).toBe(code);
}

async function compile(prompt: string): Promise<{ revision: PipelineRevision; sources: RevisionSources }> {
  const source = createMemoryCatalogSource({
    "p.pipeline.yaml": "id: p\nmodel: fake/x\nstages:\n  - id: s\n    system_prompt: " + prompt + "\n",
  });
  const outcome = await compilePipelineRevision(source, catalogPath("p.pipeline.yaml"), { requireIo: false });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.issues));
  return outcome.value;
}

export function defineRevisionStoreConformance(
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

    const pipelineTarget: ChannelTarget = { kind: "pipeline", projectKey: "proj", entry: catalogPath("p.pipeline.yaml") };
    const agentTarget: ChannelTarget = { kind: "agent", projectKey: "proj", agentId: "helper" };

    it("sets, gets and lists pipeline channels", async () => {
      const one = await compile("one");
      const two = await compile("two");
      await store.putPipelineRevision(owner, one.revision, one.sources);
      await store.putPipelineRevision(owner, two.revision, two.sources);

      const set = await store.setChannel(owner, pipelineTarget, "stable", one.revision.hash);
      expect(set).toMatchObject({ channel: "stable", revision: one.revision.hash });
      await store.setChannel(owner, pipelineTarget, "beta", two.revision.hash);
      expect((await store.getChannel(owner, pipelineTarget, "stable"))?.revision).toBe(one.revision.hash);

      await store.setChannel(owner, pipelineTarget, "stable", two.revision.hash);
      expect((await store.getChannel(owner, pipelineTarget, "stable"))?.revision).toBe(two.revision.hash);
      expect((await store.listChannels(owner, pipelineTarget)).map((c) => [c.channel, c.revision])).toEqual([
        ["beta", two.revision.hash],
        ["stable", two.revision.hash],
      ]);
      expect(await store.getChannel(owner, pipelineTarget, "missing")).toBeUndefined();
    });

    it("lists channels in byte order", async () => {
      const one = await compile("one");
      await store.putPipelineRevision(owner, one.revision, one.sources);
      const sorted = ["v-1", "v-2", "v.1", "v.2", "v1", "v10", "v2", "v_1", "v_2", "va"];
      for (const channel of ["v_2", "v2", "v.1", "va", "v-2", "v10", "v_1", "v.2", "v1", "v-1"]) {
        await store.setChannel(owner, pipelineTarget, channel, one.revision.hash);
      }
      expect((await store.listChannels(owner, pipelineTarget)).map((c) => c.channel)).toEqual(sorted);
    });

    it("sets agent channels to a stored revision number", async () => {
      await fixture.seedAgentRevision(owner, "proj", "helper", 1);
      await fixture.seedAgentRevision(owner, "proj", "helper", 2);
      await store.setChannel(owner, agentTarget, "stable", 1);
      expect((await store.getChannel(owner, agentTarget, "stable"))?.revision).toBe(1);
      expect(await store.listChannels(owner, agentTarget)).toEqual([
        expect.objectContaining({ channel: "stable", revision: 1 }),
      ]);
      expect(await store.listChannels(owner, pipelineTarget)).toEqual([]);
    });

    it("keeps two projects' channels for the same pipeline path apart", async () => {
      const one = await compile("one");
      await store.putPipelineRevision(owner, one.revision, one.sources);
      const otherProject: ChannelTarget = { ...pipelineTarget, projectKey: "other-proj" } as ChannelTarget;
      await store.setChannel(owner, pipelineTarget, "stable", one.revision.hash);
      expect(await store.getChannel(owner, otherProject, "stable")).toBeUndefined();
      expect(await store.listChannels(owner, otherProject)).toEqual([]);
    });

    it("keeps owners apart", async () => {
      const one = await compile("one");
      const other = ownerScope("someone-else");
      await store.putPipelineRevision(owner, one.revision, one.sources);
      await store.putPipelineRevision(other, one.revision, one.sources);
      await store.setChannel(owner, pipelineTarget, "stable", one.revision.hash);
      expect(await store.getChannel(other, pipelineTarget, "stable")).toBeUndefined();
      expect(await store.listChannels(other, pipelineTarget)).toEqual([]);

      await fixture.seedAgentRevision(owner, "proj", "helper", 1);
      await expectChannelError(store.setChannel(other, agentTarget, "stable", 1), "revision.not_found");
    });

    it("refuses to set the reserved latest channel and invalid names", async () => {
      const one = await compile("one");
      await store.putPipelineRevision(owner, one.revision, one.sources);
      await expectChannelError(store.setChannel(owner, pipelineTarget, "latest", one.revision.hash), "channel.reserved");
      await expectChannelError(store.setChannel(owner, pipelineTarget, "Not Valid", one.revision.hash), "channel.invalid_name");
      expect(await store.listChannels(owner, pipelineTarget)).toEqual([]);
    });

    it("refuses a revision that isn't stored for the target", async () => {
      const one = await compile("one");
      await expectChannelError(
        store.setChannel(owner, pipelineTarget, "stable", "sha256:" + "0".repeat(64)),
        "revision.not_found",
      );
      await store.putPipelineRevision(owner, one.revision, one.sources);
      const otherEntry: ChannelTarget = { kind: "pipeline", projectKey: "proj", entry: catalogPath("other.pipeline.yaml") };
      await expectChannelError(store.setChannel(owner, otherEntry, "stable", one.revision.hash), "revision.not_found");
      await expectChannelError(store.setChannel(owner, agentTarget, "stable", 7), "revision.not_found");
      await expectChannelError(store.setChannel(owner, pipelineTarget, "stable", 1), "revision.not_found");
    });
  });
}
