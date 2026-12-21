import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFileAuthorSessionStore, MemoryAuthorSessionStore } from "../src/agents/authorSessionStore.js";
import { defineAuthorSessionStoreConformance } from "../src/conformance/authorSessionStoreConformance.js";

defineAuthorSessionStoreConformance("memory", () => ({ store: new MemoryAuthorSessionStore() }));

defineAuthorSessionStoreConformance("files", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "sf-author-store-"));
  return { store: createFileAuthorSessionStore(home), dispose: () => rm(home, { recursive: true, force: true }) };
});
