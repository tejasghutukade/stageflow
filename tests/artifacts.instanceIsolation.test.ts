import type { ArtifactStorePort } from "../src/artifacts/storePort.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createArtifactHostServices, createBindingQuery } from "../src/artifacts/bindingQuery.js";
import { createBindingCatalog } from "../src/artifacts/bindings.js";
import { createProgramValidation } from "../src/artifacts/program.js";
import { createArtifactRefresh } from "../src/artifacts/refresh.js";
import { createRefreshShare } from "../src/artifacts/refreshShare.js";
import { createSessionArtifactScope, SESSION_ARTIFACT_RATE_LIMIT } from "../src/artifacts/sessionScope.js";

describe("artifact owner state isolation", () => {
  it("keeps binding-query budgets on the instance that recorded them", () => {
    const left = createBindingQuery(createArtifactRefresh());
    const right = createBindingQuery(createArtifactRefresh());
    left.seedBudget("artifact-a", Date.now(), 3);
    expect(left.budgetSize()).toBe(1);
    expect(left.variantExecutionIdle()).toBe(false);
    expect(right.budgetSize()).toBe(0);
    expect(right.variantExecutionIdle()).toBe(true);
  });

  it("does not share a catalog read hook across catalogs", async () => {
    let leftReads = 0;
    let rightReads = 0;
    const left = createBindingCatalog({
      readFile: async () => {
        leftReads += 1;
        return "id: left\n";
      },
    });
    const right = createBindingCatalog({
      readFile: async () => {
        rightReads += 1;
        return "id: right\n";
      },
    });
    await left.ownerFunctionAccess("/proj", { kind: "agent", agent: "helper" }, "fn");
    expect(leftReads).toBe(1);
    expect(rightReads).toBe(0);
  });

  it("does not share the program validation gate", async () => {
    const left = createProgramValidation();
    const right = createProgramValidation();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = [left.withArtifactValidation(() => gate), left.withArtifactValidation(() => gate)];
    let leftStarted = false;
    const waiting = left.withArtifactValidation(async () => {
      leftStarted = true;
    });
    await expect(right.withArtifactValidation(async () => "right")).resolves.toBe("right");
    expect(leftStarted).toBe(false);
    release();
    await Promise.all([...held, waiting]);
    expect(leftStarted).toBe(true);
  });

  it("does not share refresh locks", async () => {
    const left = createArtifactRefresh();
    const right = createArtifactRefresh();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = left.withRefreshLock("same-key", () => gate);
    expect(left.refreshLockHeld("same-key")).toBe(true);
    expect(right.refreshLockHeld("same-key")).toBe(false);
    await expect(right.withRefreshLock("same-key", async () => "right")).resolves.toBe("right");
    release();
    await held;
    await new Promise((resolve) => setImmediate(resolve));
    expect(left.refreshLockHeld("same-key")).toBe(false);
  });

  it("does not join a refresh flight owned by another share", async () => {
    const gate = {
      tryBeginRefreshLeader: () => true,
      refreshLeaderEntered: () => undefined,
    };
    const left = createRefreshShare(gate);
    const right = createRefreshShare(gate);
    let release!: (value: string) => void;
    const pending = left.coordinateRefresh(
      "same-key",
      { ifStale: true },
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
      async () => "again",
      { onCapacity: () => "capacity" },
    );
    expect(left.refreshInFlightCount()).toBe(1);
    expect(right.refreshInFlightCount()).toBe(0);
    await expect(
      right.coordinateRefresh(
        "same-key",
        { ifStale: true },
        async () => "right",
        async () => "again",
        { onCapacity: () => "capacity" },
      ),
    ).resolves.toBe("right");
    expect(left.refreshInFlightCount()).toBe(1);
    expect(right.refreshJoinerCount("same-key")).toBe(0);
    release("left");
    await expect(pending).resolves.toBe("left");
    expect(left.refreshInFlightCount()).toBe(0);
  });

  it("does not share the session artifact rate limit", async () => {
    const store = { countSessionArtifacts: async () => 0 } as unknown as ArtifactStorePort;
    const left = createSessionArtifactScope();
    const right = createSessionArtifactScope();
    for (let index = 0; index < SESSION_ARTIFACT_RATE_LIMIT; index += 1) {
      await left.assertSessionArtifactCaps(store, LOCAL_OWNER, "session-1", 1, 1_000);
    }
    await expect(left.assertSessionArtifactCaps(store, LOCAL_OWNER, "session-1", 1, 1_000)).rejects.toThrow(/Too many session artifacts/);
    await expect(right.assertSessionArtifactCaps(store, LOCAL_OWNER, "session-1", 1, 1_000)).resolves.toBeUndefined();
    expect(createArtifactHostServices().queries.budgetSize()).toBe(0);
  });
});
