import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineDraftStoreConformance } from "../src/conformance/draftStoreConformance.js";
import { MemoryDraftStore } from "../src/drafts/draftStore.js";
import { createFileDraftStore } from "../src/drafts/fileDraftStore.js";

defineDraftStoreConformance("memory", () => ({ store: new MemoryDraftStore() }));

defineDraftStoreConformance("files", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "sf-drafts-"));
  return { store: createFileDraftStore({ home }), dispose: () => rm(home, { recursive: true, force: true }) };
});
