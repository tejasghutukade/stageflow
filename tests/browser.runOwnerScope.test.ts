import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runOwnerScope } from "../src/browser/ownerScope.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { storedBrowserOwners } from "../src/runtime/browserOwners.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("browser scope from the stored run owner", () => {
  it("gives a run owned by 'other' scope 'other', a local run 'local', and no run the entry owner", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-bscope-"));
    dirs.push(root);
    const store = createRunStore({ rootDir: root });
    const other = await store.createRun({ owner: ownerScope("other"), pipelineId: "p", taskYaml: "id: t\ngoal: g\n" });
    const local = await store.createRun({ owner: LOCAL_OWNER, pipelineId: "p", taskYaml: "id: t\ngoal: g\n" });
    const owners = storedBrowserOwners(store, LOCAL_OWNER);
    expect(await runOwnerScope(owners, { runId: other.runId })).toBe("other");
    expect(await runOwnerScope(owners, { runId: local.runId })).toBe("local");
    expect(await runOwnerScope(owners)).toBe("local");
  });
});
