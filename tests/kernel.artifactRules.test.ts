import { describe, expect, it } from "vitest";
import {
  argsHash,
  artifactSearchTerms,
  liveRefreshState,
  reconcileLiveSnapshots,
  type LiveBinding,
  type LiveSnapshotRow,
} from "../src/kernel/index.js";

const binding = (id: string, fn: string, args: Record<string, unknown> = {}): LiveBinding => ({ id, function: fn, args });
const snap = (id: string, args: Record<string, unknown>, status: string, fetched_at: string): LiveSnapshotRow => ({
  binding_id: id,
  args_hash: argsHash(args),
  status,
  fetched_at,
});
const manifest = (bindings: LiveBinding[]) =>
  JSON.stringify({ kind: "live.declarative", format: "openui-lang", library: { name: "stageflow", version: "1.0.0" }, bindings });

describe("kernel artifact rules", () => {
  it("drops every snapshot and resets the live status when the new version is not live", () => {
    expect(reconcileLiveSnapshots({ snapshots: [snap("a", {}, "ok", "t1")], bindings: null, previousManifestJson: null })).toEqual({
      keep: [],
      live: { live_status: null, last_refreshed_at: null, last_error_code: null },
    });
  });

  it("keeps the snapshots still asked for and reports their status", () => {
    const kept = snap("a", {}, "ok", "2026-01-02");
    const variantArgs = snap("a", { page: 2 }, "ok", "2026-01-03");
    const dropped = snap("gone", {}, "ok", "2026-01-04");
    const result = reconcileLiveSnapshots({
      snapshots: [kept, variantArgs, dropped],
      bindings: [binding("a", "fn_a"), binding("b", "fn_b")],
      previousManifestJson: null,
    });
    expect(result.keep).toEqual([kept]);
    expect(result.live).toEqual({ live_status: "stale", last_refreshed_at: "2026-01-02", last_error_code: null });
  });

  it("drops a snapshot whose binding now calls another function", () => {
    const previousManifestJson = manifest([binding("a", "old_fn")]);
    const result = reconcileLiveSnapshots({
      snapshots: [snap("a", {}, "ok", "2026-01-02")],
      bindings: [binding("a", "new_fn")],
      previousManifestJson,
    });
    expect(result.keep).toEqual([]);
    expect(result.live.live_status).toBeNull();
  });

  it("adds snapshots up to a live status", () => {
    const bindings = [binding("a", "fn"), binding("b", "fn")];
    const both = [snap("a", {}, "ok", "2026-01-02"), snap("b", {}, "ok", "2026-01-05")];
    expect(liveRefreshState(both, bindings)).toEqual({ status: "fresh", last_refreshed_at: "2026-01-05" });
    expect(liveRefreshState(both, bindings, true)).toEqual({ status: "stale", last_refreshed_at: "2026-01-05" });
    expect(liveRefreshState([snap("a", {}, "error", "2026-01-02")], bindings)).toEqual({ status: "error", last_refreshed_at: null });
  });

  it("parses search terms: operators dropped, at most 16", () => {
    expect(artifactSearchTerms("revenue AND report* OR not")).toEqual(["revenue", "report"]);
    expect(artifactSearchTerms(Array.from({ length: 20 }, (_, index) => `t${index}`).join(" "))).toHaveLength(16);
    expect(artifactSearchTerms("!!! ...")).toEqual([]);
  });
});
