import { describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { runHiddenFrom } from "../src/owner/runOwner.js";
import type { RunMeta } from "../src/runstore/port.js";

const storeWith = (read: (runId: string) => Promise<Pick<RunMeta, "ownerScope">>) => ({
  readRunMeta: ((_owner: unknown, runId: string) => read(runId)) as unknown as (owner: OwnerScope, runId: string) => Promise<RunMeta>,
});

describe("runHiddenFrom", () => {
  it("hides another owner's run and shows the caller's own", async () => {
    const store = storeWith(async () => ({ ownerScope: "tenant-b" }));
    expect(await runHiddenFrom(store, "r1", LOCAL_OWNER)).toBe(true);
    expect(await runHiddenFrom(store, "r1", ownerScope("tenant-b"))).toBe(false);
  });

  it("lets a missing run through, so the route answers its own not found", async () => {
    const store = storeWith(async (runId) => {
      throw new Error(`Run not found: ${runId}`);
    });
    expect(await runHiddenFrom(store, "r1", LOCAL_OWNER)).toBe(false);
  });

  it("fails on any other store error instead of letting the request through", async () => {
    const store = storeWith(async () => {
      throw new Error("database is locked");
    });
    await expect(runHiddenFrom(store, "r1", LOCAL_OWNER)).rejects.toThrow("database is locked");
  });
});
