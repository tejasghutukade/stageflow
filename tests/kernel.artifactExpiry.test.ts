import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETENTION_WINDOWS,
  MemoryArtifactStore,
  indexedExpiresAt,
  retentionWindowsFromEnv,
  stampIndexedExpiresAt,
  type OwnerScope,
  type RetentionWindows,
} from "../src/kernel/index.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const FINISHED = "2026-01-01T00:00:00.000Z";
const plus = (ms: number) => new Date(Date.parse(FINISHED) + ms).toISOString();

describe("kernel artifact expiry", () => {
  it("adds the purge window for the run's status to finished_at", () => {
    const windows: RetentionWindows = retentionWindowsFromEnv({});
    expect(windows).toEqual(DEFAULT_RETENTION_WINDOWS);
    expect(indexedExpiresAt("succeeded", FINISHED, {})).toBe(plus(windows.succeeded.purgeMs));
    expect(indexedExpiresAt("failed", FINISHED, {})).toBe(plus(windows.failed.purgeMs));
    expect(indexedExpiresAt("cancelled", FINISHED, {})).toBe(plus(windows.cancelled.purgeMs));
  });

  it("reads the purge window override from the env it is given", () => {
    expect(indexedExpiresAt("succeeded", FINISHED, { STAGEFLOW_PURGE_SUCCEEDED_MS: "1000" })).toBe(plus(1000));
  });

  it("has no expiry until the run is terminal and finished", () => {
    expect(indexedExpiresAt("running", FINISHED, {})).toBeNull();
    expect(indexedExpiresAt("succeeded", null, {})).toBeNull();
    expect(indexedExpiresAt("succeeded", "", {})).toBeNull();
    expect(indexedExpiresAt("succeeded", "not a date", {})).toBeNull();
  });

  it("stamps the date through the artifact store", async () => {
    const owner: OwnerScope = LOCAL_OWNER;
    const store = new MemoryArtifactStore();
    const calls: Array<[string, string]> = [];
    store.stampIndexedExpiry = async (_owner, runId, expires) => {
      calls.push([runId, expires]);
    };
    await stampIndexedExpiresAt(store, owner, "r1", "failed", FINISHED, {});
    await stampIndexedExpiresAt(store, owner, "r2", "running", FINISHED, {});
    expect(calls).toEqual([["r1", plus(DEFAULT_RETENTION_WINDOWS.failed.purgeMs)]]);
  });
});
