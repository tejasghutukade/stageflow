import { loadStoredLiveBindings } from "./htmlManifest.js";
import { argsHash, type LiveBinding } from "./manifest.js";

/**
 * Live snapshot rules every artifact store applies: which snapshots a version keeps and the live
 * status they add up to. Pure functions over rows, exported from `stageflow/kernel`.
 */

/** The fields of a snapshot row these rules read. */
export type LiveSnapshotRow = {
  binding_id: string;
  args_hash: string;
  fetched_at: string;
  status: string;
};

/** The live status columns of an artifact row. */
export type LiveStatusColumns = {
  live_status: "fresh" | "stale" | "error" | null;
  last_refreshed_at: string | null;
  last_error_code: string | null;
};

/** Identifies one snapshot: a binding and the hash of its arguments. */
export function pairKey(bindingId: string, hash: string): string {
  return `${bindingId}\0${hash}`;
}

/** The `ok` snapshots of these bindings' default arguments. */
export function successfulSnapshots<Row extends LiveSnapshotRow>(rows: Row[], bindings: readonly LiveBinding[]): Row[] {
  const wanted = new Set(bindings.map((binding) => pairKey(binding.id, argsHash(binding.args))));
  return rows.filter((row) => row.status === "ok" && wanted.has(pairKey(row.binding_id, row.args_hash)));
}

function newestFetched(rows: readonly LiveSnapshotRow[]): string | null {
  let newest: string | null = null;
  for (const row of rows) {
    if (newest === null || row.fetched_at > newest) newest = row.fetched_at;
  }
  return newest;
}

/**
 * The live status the snapshots add up to: `fresh` when every binding has an `ok` snapshot and the
 * refresh did not fail, `stale` when some do, else `error`.
 */
export function liveRefreshState(
  rows: readonly LiveSnapshotRow[],
  bindings: readonly LiveBinding[],
  failed = false,
): { status: "fresh" | "stale" | "error"; last_refreshed_at: string | null } {
  const ok = successfulSnapshots([...rows], bindings);
  if (!failed && bindings.length > 0 && ok.length === bindings.length) {
    return { status: "fresh", last_refreshed_at: newestFetched(ok) };
  }
  if (ok.length > 0) return { status: "stale", last_refreshed_at: newestFetched(ok) };
  return { status: "error", last_refreshed_at: null };
}

/**
 * What a new version does to the artifact's live snapshots (`commitVersion`). `bindings` are the new
 * version's live bindings, or null when it is not live; `previousManifestJson` is the manifest of
 * the version before it, or null for version 1.
 *
 * Keeps the snapshots the new version still asks for, except those whose binding now calls another
 * function, and returns the live status of what is kept: all null when no `ok` snapshot is left.
 */
export function reconcileLiveSnapshots<Row extends LiveSnapshotRow>(input: {
  snapshots: readonly Row[];
  bindings: readonly LiveBinding[] | null;
  previousManifestJson: string | null;
}): { keep: Row[]; live: LiveStatusColumns } {
  const reset: LiveStatusColumns = { live_status: null, last_refreshed_at: null, last_error_code: null };
  const { bindings } = input;
  if (bindings === null) return { keep: [], live: reset };
  const keep = new Set(bindings.map((binding) => pairKey(binding.id, argsHash(binding.args))));
  const previousFunctions = new Map<string, string>();
  for (const binding of loadStoredLiveBindings(input.previousManifestJson)?.bindings ?? []) {
    previousFunctions.set(binding.id, binding.function);
  }
  for (const binding of bindings) {
    const before = previousFunctions.get(binding.id);
    if (before !== undefined && before !== binding.function) keep.delete(pairKey(binding.id, argsHash(binding.args)));
  }
  const kept = input.snapshots.filter((row) => keep.has(pairKey(row.binding_id, row.args_hash)));
  if (successfulSnapshots(kept, bindings).length === 0) return { keep: kept, live: reset };
  const state = liveRefreshState(kept, bindings);
  return { keep: kept, live: { live_status: state.status, last_refreshed_at: state.last_refreshed_at, last_error_code: null } };
}
