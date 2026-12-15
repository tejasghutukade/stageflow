import { describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { runHiddenFrom } from "../src/owner/runOwner.js";

const storeWith = (lookup: (runId: string) => Promise<OwnerScope | undefined>) => ({
  readRunOwnerAllOwners: lookup,
});

describe("runHiddenFrom", () => {
  it("hides another owner's run and shows the caller's own", async () => {
    const store = storeWith(async () => ownerScope("tenant-b"));
    expect(await runHiddenFrom(store, "r1", LOCAL_OWNER)).toBe(true);
    expect(await runHiddenFrom(store, "r1", ownerScope("tenant-b"))).toBe(false);
  });

  it("lets a missing run through, so the route answers its own not found", async () => {
    const store = storeWith(async () => undefined);
    expect(await runHiddenFrom(store, "r1", LOCAL_OWNER)).toBe(false);
  });

  it("fails on a store error instead of letting the request through", async () => {
    const store = storeWith(async () => {
      throw new Error("database is locked");
    });
    await expect(runHiddenFrom(store, "r1", LOCAL_OWNER)).rejects.toThrow("database is locked");
  });
});
