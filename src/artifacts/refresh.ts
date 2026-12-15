import { AsyncLocalStorage } from "node:async_hooks";
import type Database from "better-sqlite3";
import { scrubSecrets, SECRET_KEY_RE } from "../compaction/scrub.js";
import { payloadInstanceMismatch } from "../envelope/payloadSchema.js";
import type { FunctionDefinition } from "../config/loadFunction.js";
import type { FunctionCallInput, FunctionRunView } from "../functions/invoke.js";
import type { FunctionInvoker } from "../functions/invoke.js";
import { FunctionError } from "../functions/service.js";
import type { FunctionService } from "../functions/service.js";
import { createBindingCatalog, type BindingCatalog } from "./bindings.js";
import { expiredContentMessage } from "./content.js";
import { LIVE_SNAPSHOT_MAX_BYTES, ArtifactPublishError } from "./limits.js";
import { loadStoredLiveBindings } from "./htmlManifest.js";
import { argsHash, type LiveBinding, type LiveBindingSet } from "./manifest.js";
import { ArtifactQueryError } from "./query.js";
import { ownerFromRow } from "./owners.js";
import type { ArtifactOwner } from "./record.js";
import { isLiveKind } from "./kinds.js";
import { storedProjectMatches } from "./projectIdentity.js";
import {
  effectiveTtlSeconds,
  REFRESH_RETRY_AFTER_SECONDS,
  snapshotNeedsRefresh,
  type ArtifactSnapshotSource,
} from "./refreshPolicy.js";
import { createRefreshShare, type RefreshShare, type RefreshShareOptions } from "./refreshShare.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ArtifactStorePort, LiveArtifactRow } from "./storePort.js";
import { sqliteArtifactStore } from "../runstore/sqlite/artifactStore.js";

export type ArtifactRefreshDeps = {
  owner: OwnerScope;
  /** Absolute catalog path (or the wire id when the project has no catalog root). Used to load functions. */
  projectRoot: string;
  /** The artifact's wire project id, as stored in `project_root_id`. Symbolic ids (`workspace`) differ from `projectRoot`. */
  projectId?: string;
  now?: () => string;
  /** Defaults to the Host function invoker. Tests pass a spy. Eligibility failures do not call it. */
  invoke?: (projectRoot: string, input: FunctionCallInput) => Promise<FunctionRunView>;
  /** The Host's function invoker, for pinned definitions and the default `invoke`. Defaults to the one the refresh was built with. */
  functions?: FunctionInvoker;
};

export type ArtifactSnapshotView = {
  binding_id: string;
  args_hash: string;
  value: unknown;
  fetched_at: string;
  duration_ms: number;
  status: string;
  error_code: string | null;
  source?: ArtifactSnapshotSource;
};

export type ArtifactRefreshResult = {
  status: string | null;
  snapshots: ArtifactSnapshotView[];
  last_refreshed_at: string | null;
  last_error_code: string | null;
  errors: Array<{ binding_id: string; code: string }>;
  retry_after_seconds?: number;
};

type SnapshotRow = {
  binding_id: string;
  args_hash: string;
  value_json: string | null;
  fetched_at: string;
  duration_ms: number;
  status: string;
  error_code: string | null;
};

type ArtifactLiveRow = LiveArtifactRow;

/**
 * Per-key lock order is the publish lock, then this refresh lock.
 * Publish holds only the publish lock, so a new version can commit while a refresh
 * is running the function. The snapshot write then sees the new version and discards
 * its result. Delete holds the publish lock and then this lock. The refresh lock is
 * reentrant for the same key, so a delete started from inside that refresh runs at
 * once and the snapshot write sees the artifact is gone.
 *
 * At most 32 refresh executions wait behind the one that is running. The next
 * caller that needs its own execution is refused with artifact.resource_limit
 * and the last stored snapshots. Callers that only join an in-flight execution,
 * and ifStale callers that reuse a fresh snapshot, do not take one of those slots.
 * Mutate callers (delete) queue ahead of refresh callers that are waiting on this
 * lock. They are not subject to the cap. Aborting a joined caller does not cancel
 * the shared execution.
 */
type RefreshJob = { kind: RefreshLockKind; run: () => Promise<void> };

type RefreshLockState = {
  held: AsyncLocalStorage<Set<string>>;
  queues: Map<string, RefreshJob[]>;
  running: Map<string, RefreshLockKind>;
  leaders: Map<string, number>;
};

export const REFRESH_QUEUE_WAITING = 32;
export const SNAPSHOT_MAX_DEPTH = 64;
export const SNAPSHOT_MAX_NODES = 200_000;
export const REFRESH_RECOVERY_STALE_MS = 10 * 60 * 1000;

export type RefreshLockKind = "refresh" | "mutate";

function bumpCount(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function refreshExecutionCount(state: RefreshLockState, key: string): number {
  let count = state.running.get(key) === "refresh" ? 1 : 0;
  count += (state.queues.get(key) ?? []).filter((job) => job.kind === "refresh").length;
  count += state.leaders.get(key) ?? 0;
  return count;
}

function tryBeginRefreshLeader(state: RefreshLockState, key: string): boolean {
  if (refreshExecutionCount(state, key) > REFRESH_QUEUE_WAITING) return false;
  bumpCount(state.leaders, key, 1);
  return true;
}

function refreshLeaderEntered(state: RefreshLockState, key: string): void {
  bumpCount(state.leaders, key, -1);
}

function heldRefreshKeys(state: RefreshLockState): string[] {
  return [...new Set([...state.running.keys(), ...state.queues.keys()])];
}

function pumpRefreshLock(state: RefreshLockState, key: string): void {
  if (state.running.has(key)) return;
  const queue = state.queues.get(key);
  if (!queue || queue.length === 0) {
    state.queues.delete(key);
    return;
  }
  const job = queue.shift()!;
  if (queue.length === 0) state.queues.delete(key);
  state.running.set(key, job.kind);
  const nextHeld = new Set(state.held.getStore());
  nextHeld.add(key);
  void state.held
    .run(nextHeld, job.run)
    .finally(() => {
      state.running.delete(key);
      pumpRefreshLock(state, key);
    });
}

function refreshLockHeld(state: RefreshLockState, key: string): boolean {
  return state.running.has(key) || (state.queues.get(key)?.length ?? 0) > 0;
}

function withRefreshLock<T>(
  state: RefreshLockState,
  key: string,
  fn: () => Promise<T>,
  kind: RefreshLockKind = "refresh",
): Promise<T> {
  const held = state.held.getStore();
  if (held?.has(key)) return fn();
  return new Promise<T>((resolve, reject) => {
    const job = {
      kind,
      run: async () => {
        try {
          resolve(await fn());
        } catch (error) {
          reject(error);
        }
      },
    };
    let queue = state.queues.get(key);
    if (!queue) {
      queue = [];
      state.queues.set(key, queue);
    }
    if (kind === "mutate") {
      const nextRefresh = queue.findIndex((entry) => entry.kind === "refresh");
      if (nextRefresh === -1) queue.push(job);
      else queue.splice(nextRefresh, 0, job);
    } else {
      queue.push(job);
    }
    pumpRefreshLock(state, key);
  });
}

export type ArtifactRefresh = {
  catalog: BindingCatalog;
  /** The Host's function invoker, when the refresh was built with one. */
  functions: FunctionInvoker | undefined;
  share: RefreshShare;
  refreshShareIdle(): boolean;
  refreshLockHeld(key: string): boolean;
  withRefreshLock<T>(key: string, fn: () => Promise<T>, kind?: RefreshLockKind): Promise<T>;
  refreshArtifact(
    db: Database.Database,
    deps: ArtifactRefreshDeps,
    key: string,
    options?: ArtifactRefreshOptions,
  ): Promise<ArtifactRefreshResult>;
  recoverRefreshingArtifacts(
    db: Database.Database,
    owner: OwnerScope,
    scope?: RecoverRefreshingScope,
    nowMs?: number,
  ): Promise<number>;
};

export function createArtifactRefresh(
  catalog: BindingCatalog = createBindingCatalog(),
  functions?: FunctionInvoker,
): ArtifactRefresh {
  const state: RefreshLockState = {
    held: new AsyncLocalStorage(),
    queues: new Map(),
    running: new Map(),
    leaders: new Map(),
  };
  const share = createRefreshShare({
    tryBeginRefreshLeader: (key) => tryBeginRefreshLeader(state, key),
    refreshLeaderEntered: (key) => refreshLeaderEntered(state, key),
  });
  return {
    catalog,
    functions,
    share,
    refreshShareIdle: () =>
      share.refreshInFlightCount() === 0 &&
      state.leaders.size === 0 &&
      state.running.size === 0 &&
      state.queues.size === 0,
    refreshLockHeld: (key) => refreshLockHeld(state, key),
    withRefreshLock: (key, fn, kind) => withRefreshLock(state, key, fn, kind),
    refreshArtifact: (db, deps, key, options) =>
      runRefreshArtifact(state, share, catalog, db, withHostFunctions(deps, functions), key, options),
    recoverRefreshingArtifacts: (db, owner, scope, nowMs) =>
      recoverRefreshingArtifacts(db, owner, scope, nowMs, heldRefreshKeys(state)),
  };
}


export function projectMatches(stored: string, projectRoot: string, projectId?: string): boolean {
  return storedProjectMatches(stored, { id: projectId, path: projectRoot });
}

function jsonByteUpperBound(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") return 24;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8") * 2 + 2;
  if (Array.isArray(value)) {
    let total = 2;
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) total += 1;
      total += jsonByteUpperBound(value[index]);
    }
    return total;
  }
  if (typeof value === "object") {
    let total = 2;
    let first = true;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (!first) total += 1;
      first = false;
      total += Buffer.byteLength(JSON.stringify(key), "utf8") + 1;
      total += jsonByteUpperBound((value as Record<string, unknown>)[key]);
    }
    return total;
  }
  return 4;
}

export function snapshotSerializedTooLarge(value: unknown): boolean {
  if (typeof value === "string") return value.length + 2 > LIVE_SNAPSHOT_MAX_BYTES;
  const limit = snapshotShapeLimit(value);
  if (limit !== null) return limit === "nodes";
  return jsonByteUpperBound(value) > LIVE_SNAPSHOT_MAX_BYTES;
}

export function snapshotShapeLimit(value: unknown): "depth" | "nodes" | null {
  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    nodes += 1;
    if (nodes > SNAPSHOT_MAX_NODES) return "nodes";
    if (item.depth > SNAPSHOT_MAX_DEPTH) return "depth";
    if (Array.isArray(item.value)) {
      if (item.value.length > 0 && item.depth + 1 > SNAPSHOT_MAX_DEPTH) return "depth";
      if (nodes + item.value.length > SNAPSHOT_MAX_NODES) return "nodes";
      for (let index = item.value.length - 1; index >= 0; index -= 1) {
        const child = item.value[index];
        if (child !== null && typeof child === "object") stack.push({ value: child, depth: item.depth + 1 });
        else nodes += 1;
      }
      continue;
    }
    if (item.value !== null && typeof item.value === "object") {
      const children = Object.values(item.value as Record<string, unknown>);
      if (children.length > 0 && item.depth + 1 > SNAPSHOT_MAX_DEPTH) return "depth";
      if (nodes + children.length > SNAPSHOT_MAX_NODES) return "nodes";
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (child !== null && typeof child === "object") stack.push({ value: child, depth: item.depth + 1 });
        else nodes += 1;
      }
    }
  }
  return null;
}

export function scrubSnapshotValue(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return scrubSecrets(value);
  if (Array.isArray(value)) return value.map((entry) => scrubSnapshotValue(entry));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_RE.test(key) ? "[redacted]" : scrubSnapshotValue(child);
    }
    return out;
  }
  return null;
}

function viewOf(row: SnapshotRow): ArtifactSnapshotView {
  let value: unknown = null;
  if (row.value_json) {
    try {
      value = JSON.parse(row.value_json) as unknown;
    } catch {
      value = null;
    }
  }
  return {
    binding_id: row.binding_id,
    args_hash: row.args_hash,
    value,
    fetched_at: row.fetched_at,
    duration_ms: row.duration_ms,
    status: row.status,
    error_code: row.error_code,
  };
}

/** Artifact rows go through the store; the handle stays for the functions tables a refresh runs. */
function artifactsOf(db: Database.Database): ArtifactStorePort {
  return sqliteArtifactStore(db);
}

function loadRow(artifacts: ArtifactStorePort, owner: OwnerScope, key: string): Promise<ArtifactLiveRow | undefined> {
  return artifacts.getLiveRow(owner, key);
}

/** Rows for the given bindings' default-args pairs only; variant rows are left out. */
async function snapshotRows(
  artifacts: ArtifactStorePort,
  owner: OwnerScope,
  key: string,
  bindings: readonly LiveBinding[],
): Promise<SnapshotRow[]> {
  const wanted = new Set(bindings.map((binding) => pairKey(binding.id, argsHash(binding.args))));
  if (wanted.size === 0) return [];
  const rows = await artifacts.listSnapshots(owner, key);
  return rows.filter((row) => wanted.has(pairKey(row.binding_id, row.args_hash)));
}

export function pairKey(bindingId: string, hash: string): string {
  return `${bindingId}\0${hash}`;
}

function currentSnapshots(rows: SnapshotRow[], bindings: readonly LiveBinding[]): ArtifactSnapshotView[] {
  const wanted = new Set(bindings.map((binding) => pairKey(binding.id, argsHash(binding.args))));
  return rows.filter((row) => wanted.has(pairKey(row.binding_id, row.args_hash))).map(viewOf);
}

export function successfulSnapshots(rows: SnapshotRow[], bindings: readonly LiveBinding[]): SnapshotRow[] {
  const wanted = new Set(bindings.map((binding) => pairKey(binding.id, argsHash(binding.args))));
  return rows.filter((row) => row.status === "ok" && wanted.has(pairKey(row.binding_id, row.args_hash)));
}

function newestFetched(rows: readonly SnapshotRow[]): string | null {
  let newest: string | null = null;
  for (const row of rows) {
    if (newest === null || row.fetched_at > newest) newest = row.fetched_at;
  }
  return newest;
}

export function liveRefreshState(
  rows: readonly SnapshotRow[],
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

function assertLiveRow(row: ArtifactLiveRow | undefined, projectRoot: string, projectId?: string): ArtifactLiveRow {
  if (!row || row.deleted_at || !projectMatches(row.project_root_id, projectRoot, projectId)) {
    throw new ArtifactQueryError(404, "artifact.not_found", "Artifact not found");
  }
  if (!isLiveKind(row.kind)) {
    throw new ArtifactQueryError(404, "artifact.not_live", "Artifact is not live");
  }
  if (row.status === "expired") {
    throw new ArtifactQueryError(404, "artifact.content_unavailable", expiredContentMessage(row.expired_reason));
  }
  return row;
}

export async function readArtifactSnapshots(
  artifacts: ArtifactStorePort,
  owner: OwnerScope,
  key: string,
  projectRoot?: string,
  projectId?: string,
): Promise<ArtifactRefreshResult> {
  const row = await loadRow(artifacts, owner, key);
  if (!row || row.deleted_at || (projectRoot !== undefined && !projectMatches(row.project_root_id, projectRoot, projectId))) {
    throw new ArtifactQueryError(404, "artifact.not_found", "Artifact not found");
  }
  if (!isLiveKind(row.kind)) {
    throw new ArtifactQueryError(404, "artifact.not_live", "Artifact is not live");
  }
  if (row.status === "expired") {
    throw new ArtifactQueryError(404, "artifact.content_unavailable", expiredContentMessage(row.expired_reason));
  }
  const manifest = loadStoredLiveBindings(row.manifest_json);
  const bindings = manifest?.bindings ?? [];
  return {
    status: row.live_status,
    snapshots: currentSnapshots(await snapshotRows(artifacts, owner, key, bindings), bindings),
    last_refreshed_at: row.last_refreshed_at,
    last_error_code: row.last_error_code,
    errors: [],
  };
}

/** `deps` with the function invoker (the caller's, else the Host's) acting for the artifact's owner. */
export function withHostFunctions(deps: ArtifactRefreshDeps, functions: FunctionInvoker | undefined): ArtifactRefreshDeps {
  const invoker = deps.functions ?? functions;
  return invoker === undefined ? deps : { ...deps, functions: invoker.forOwner(deps.owner) };
}

export function refreshFunctions(deps: ArtifactRefreshDeps): FunctionInvoker {
  if (deps.functions === undefined) throw new Error("artifact refresh needs the Host's function invoker");
  return deps.functions;
}

export function invokeFor(deps: ArtifactRefreshDeps): NonNullable<ArtifactRefreshDeps["invoke"]> {
  if (deps.invoke) return deps.invoke;
  const invoker = refreshFunctions(deps);
  return (projectRoot, input) => invoker.call(projectRoot, input);
}

function errorCode(view: FunctionRunView): string {
  if (view.code === "resource_limit") return "artifact.resource_limit";
  if (view.code && view.code.length > 0) return view.code;
  return "artifact.refresh_failed";
}

export async function loadPinnedFunction(
  service: FunctionService,
  projectRoot: string,
  functionId: string,
): Promise<{ definition: FunctionDefinition; revision: number } | undefined> {
  try {
    const detail = await service.get(projectRoot, functionId);
    if (!detail.definition || detail.revision <= 0) return undefined;
    return { definition: detail.definition, revision: detail.revision };
  } catch {
    return undefined;
  }
}

export type ArtifactRefreshOptions = RefreshShareOptions;

async function capacityRefreshResult(
  db: Database.Database,
  deps: ArtifactRefreshDeps,
  key: string,
  options: ArtifactRefreshOptions,
): Promise<ArtifactRefreshResult> {
  const row = assertLiveRow(await loadRow(artifactsOf(db), deps.owner, key), deps.projectRoot, deps.projectId);
  const manifest = loadStoredLiveBindings(row.manifest_json);
  const bindings = manifest?.bindings ?? [];
  const selected = manifest ? [...selectBindings(manifest, options.bindingIds, options.bindingIdsIssuePath ?? "bindingIds")] : [];
  for (const id of options.skipBindingIds ?? []) {
    const index = selected.indexOf(id);
    if (index >= 0) selected.splice(index, 1);
  }
  const bindingIds = selected.length > 0 ? selected : ["artifact"];
  const snapshots = currentSnapshots(await snapshotRows(artifactsOf(db), deps.owner, key, bindings), bindings).map((snapshot) => ({
    ...snapshot,
    source: "cache" as const,
  }));
  const ok = snapshots.some((snapshot) => snapshot.status === "ok");
  return finishRefreshResult({
    status: ok ? "stale" : "error",
    snapshots,
    last_refreshed_at: ok ? row.last_refreshed_at : null,
    last_error_code: "artifact.resource_limit",
    errors: bindingIds.map((bindingId) => ({ binding_id: bindingId, code: "artifact.resource_limit" })),
  });
}

async function freshIfStaleResult(
  db: Database.Database,
  deps: ArtifactRefreshDeps,
  key: string,
  options: ArtifactRefreshOptions,
): Promise<ArtifactRefreshResult | undefined> {
  if (options.ifStale !== true) return undefined;
  const row = await loadRow(artifactsOf(db), deps.owner, key);
  if (!row || row.deleted_at || !projectMatches(row.project_root_id, deps.projectRoot, deps.projectId)) return undefined;
  if (!isLiveKind(row.kind) || row.status === "expired") return undefined;
  const manifest = loadStoredLiveBindings(row.manifest_json);
  if (!manifest) return undefined;
  let selected: Set<string>;
  try {
    selected = selectBindings(manifest, options.bindingIds, options.bindingIdsIssuePath ?? "bindingIds");
  } catch {
    return undefined;
  }
  for (const id of options.skipBindingIds ?? []) selected.delete(id);
  const existingRows = await snapshotRows(artifactsOf(db), deps.owner, key, manifest.bindings);
  const nowIso = (deps.now ?? (() => new Date().toISOString()))();
  const ttl = effectiveTtlSeconds(manifest.refresh);
  const sources = new Map<string, ArtifactSnapshotSource>();
  for (const binding of manifest.bindings) {
    if (!selected.has(binding.id)) continue;
    if (snapshotNeedsRefresh(snapshotFor(existingRows, binding), nowIso, ttl)) return undefined;
    sources.set(binding.id, "cache");
  }
  if (selected.size > 0 && sources.size !== selected.size) return undefined;
  return {
    status: row.live_status,
    snapshots: annotateSnapshots(currentSnapshots(existingRows, manifest.bindings), sources),
    last_refreshed_at: row.last_refreshed_at,
    last_error_code: row.last_error_code,
    errors: [],
  };
}

async function runRefreshArtifact(
  state: RefreshLockState,
  share: RefreshShare,
  catalog: BindingCatalog,
  db: Database.Database,
  deps: ArtifactRefreshDeps,
  key: string,
  options: ArtifactRefreshOptions = {},
): Promise<ArtifactRefreshResult> {
  return share.coordinateRefresh(
    key,
    options,
    () => withRefreshLock(state, key, () => refreshLocked(db, deps, key, options, catalog)),
    (next) => runRefreshArtifact(state, share, catalog, db, deps, key, next),
    {
      onCapacity: () => capacityRefreshResult(db, deps, key, options),
      freshCache: () => freshIfStaleResult(db, deps, key, options),
    },
  );
}

function forceTerminal(db: Database.Database, owner: OwnerScope, key: string): Promise<void> {
  return artifactsOf(db).forceRefreshTerminal(owner, key);
}

export type RecoverRefreshingScope = "startup" | "sweep";

export function recoverRefreshingArtifacts(
  db: Database.Database,
  owner: OwnerScope,
  scope: RecoverRefreshingScope = "startup",
  nowMs: number = Date.now(),
  heldKeys: readonly string[] = [],
): Promise<number> {
  if (scope === "startup") return artifactsOf(db).recoverRefreshing(owner, { scope: "startup" });
  return artifactsOf(db).recoverRefreshing(owner, {
    scope: "sweep",
    staleBefore: new Date(nowMs - REFRESH_RECOVERY_STALE_MS).toISOString(),
    heldKeys,
  });
}

function snapshotFor(rows: readonly SnapshotRow[], binding: LiveBinding): SnapshotRow | undefined {
  const hash = argsHash(binding.args);
  return rows.find((row) => row.binding_id === binding.id && row.args_hash === hash);
}

function annotateSnapshots(
  snapshots: ArtifactSnapshotView[],
  sources: ReadonlyMap<string, ArtifactSnapshotSource>,
): ArtifactSnapshotView[] {
  return snapshots.map((snapshot) => {
    const source = sources.get(snapshot.binding_id);
    return source === undefined ? snapshot : { ...snapshot, source };
  });
}

function finishRefreshResult(result: ArtifactRefreshResult): ArtifactRefreshResult {
  if (result.errors.some((error) => error.code === "artifact.resource_limit")) {
    result.retry_after_seconds = REFRESH_RETRY_AFTER_SECONDS;
  }
  return result;
}

async function refreshLocked(
  db: Database.Database,
  deps: ArtifactRefreshDeps,
  key: string,
  options: ArtifactRefreshOptions,
  catalog: BindingCatalog,
): Promise<ArtifactRefreshResult> {
  let markedRefreshing = false;
  try {
    const row = assertLiveRow(await loadRow(artifactsOf(db), deps.owner, key), deps.projectRoot, deps.projectId);
    const manifest = loadStoredLiveBindings(row.manifest_json);
    if (!manifest) {
      throw new ArtifactPublishError(400, "artifact.invalid_shape", "Live artifact manifest is not valid", [
        { path: "manifest", message: "Live artifact manifest is not valid" },
      ]);
    }
    const bindingIdsPath = options.bindingIdsIssuePath ?? "bindingIds";
    const selected = selectBindings(manifest, options.bindingIds, bindingIdsPath);
    for (const id of options.skipBindingIds ?? []) selected.delete(id);
    const invoke = invokeFor(deps);
    const now = deps.now ?? (() => new Date().toISOString());
    const artifactOwner = ownerFromRow(row);
    const startedVersion = row.current_version;
    const sources = new Map<string, ArtifactSnapshotSource>();
    const runnable = new Set<string>();
    const nowIso = now();
    const ttl = effectiveTtlSeconds(manifest.refresh);
    const existingRows = await snapshotRows(artifactsOf(db), deps.owner, key, manifest.bindings);
    for (const binding of manifest.bindings) {
      if (!selected.has(binding.id)) continue;
      if (options.ifStale === true && !snapshotNeedsRefresh(snapshotFor(existingRows, binding), nowIso, ttl)) {
        sources.set(binding.id, "cache");
        continue;
      }
      sources.set(binding.id, "executed");
      runnable.add(binding.id);
    }
    if (runnable.size === 0) {
      return finishRefreshResult({
        status: row.live_status,
        snapshots: annotateSnapshots(currentSnapshots(existingRows, manifest.bindings), sources),
        last_refreshed_at: row.last_refreshed_at,
        last_error_code: row.last_error_code,
        errors: [],
      });
    }
    await artifactsOf(db).markRefreshing(deps.owner, key, nowIso);
    markedRefreshing = true;

    const errors: Array<{ binding_id: string; code: string }> = [];
    const ready: Array<{ binding: LiveBinding; valueJson: string; duration: number }> = [];
    for (let index = 0; index < manifest.bindings.length; index += 1) {
      const binding = manifest.bindings[index]!;
      if (!runnable.has(binding.id)) continue;
      const outcome = await executeLiveBinding(refreshFunctions(deps).service, deps.projectRoot, artifactOwner, binding, index, invoke, catalog);
      if (outcome.code) errors.push({ binding_id: binding.id, code: outcome.code });
      else if (outcome.valueJson !== undefined) {
        ready.push({ binding, valueJson: outcome.valueJson, duration: outcome.duration ?? 0 });
      }
    }
    const produced = new Set(ready.map((item) => item.binding.id));
    for (const bindingId of runnable) {
      if (!produced.has(bindingId)) sources.set(bindingId, "cache");
    }

    const lastError = errors[0]?.code ?? null;
    const written = await artifactsOf(db).storeRefresh(deps.owner, key, {
      project: { projectRoot: deps.projectRoot, ...(deps.projectId !== undefined ? { projectId: deps.projectId } : {}) },
      startedVersion,
      fetchedAt: now(),
      results: ready.map((item) => ({
        bindingId: item.binding.id,
        argsHash: argsHash(item.binding.args),
        valueJson: item.valueJson,
        durationMs: item.duration,
      })),
      bindings: manifest.bindings,
      failed: errors.length > 0,
      lastErrorCode: lastError,
    });
    const stored =
      written.kind === "stored"
        ? {
            kind: "stored" as const,
            result: {
              status: written.status,
              snapshots: annotateSnapshots(
                currentSnapshots(await snapshotRows(artifactsOf(db), deps.owner, key, manifest.bindings), manifest.bindings),
                sources,
              ),
              last_refreshed_at: written.last_refreshed_at,
              last_error_code: lastError,
              errors,
            },
          }
        : written;
    markedRefreshing = false;
    if (stored.kind === "missing") {
      throw new ArtifactQueryError(404, "artifact.not_found", "Artifact not found");
    }
    if (stored.kind === "superseded") {
      return await readArtifactSnapshots(artifactsOf(db), deps.owner, key, deps.projectRoot, deps.projectId);
    }
    return finishRefreshResult(stored.result);
  } finally {
    if (markedRefreshing) {
      try {
        await forceTerminal(db, deps.owner, key);
      } catch {
        // The original failure is the one the caller sees.
      }
    }
  }
}

function selectBindings(
  manifest: LiveBindingSet,
  bindingIds: readonly string[] | undefined,
  issuePath = "bindingIds",
): Set<string> {
  if (bindingIds !== undefined && bindingIds.length === 0) {
    throw new ArtifactPublishError(400, "artifact.invalid_shape", `${issuePath} must list at least one binding`, [
      { path: issuePath, message: `${issuePath} must list at least one binding` },
    ]);
  }
  if (bindingIds === undefined) return new Set(manifest.bindings.map((binding) => binding.id));
  const known = new Set(manifest.bindings.map((binding) => binding.id));
  const issues = bindingIds
    .filter((id) => !known.has(id))
    .map((id) => ({ path: issuePath, message: `Unknown binding ${id}` }));
  if (issues.length > 0) {
    throw new ArtifactPublishError(400, "artifact.invalid_shape", "Unknown binding id", issues);
  }
  return new Set(bindingIds);
}

function outputFailure(definition: FunctionDefinition, value: unknown): string | undefined {
  if (!definition.output_schema) return undefined;
  try {
    const mismatch = payloadInstanceMismatch(value, definition.output_schema);
    return mismatch ? "invalid_output" : undefined;
  } catch {
    return "invalid_output";
  }
}

export async function executeLiveBinding(
  service: FunctionService,
  projectRoot: string,
  owner: ArtifactOwner,
  binding: LiveBinding,
  index: number,
  invoke: NonNullable<ArtifactRefreshDeps["invoke"]>,
  catalog: BindingCatalog,
  pinned?: { definition: FunctionDefinition; revision: number },
): Promise<{ code?: string; valueJson?: string; duration?: number }> {
  try {
    const loaded = pinned ?? (await loadPinnedFunction(service, projectRoot, binding.function));
    const checked = await catalog.checkBinding(projectRoot, owner, binding, index, loaded?.definition);
    if (checked.failure) return { code: checked.failure.code };
    if (!loaded) return { code: "artifact.function_changed" };
    const started = Date.now();
    let view: FunctionRunView;
    try {
      view = await invoke(projectRoot, {
        functionId: binding.function,
        kind: "tool",
        revision: loaded.revision,
        input: { kind: "tool", input: binding.args, envelope: null },
        historyKind: "artifact",
        grants: checked.grants,
      });
    } catch (error) {
      if (error instanceof FunctionError && error.code === "function.revision_not_found") {
        return { code: "artifact.function_changed" };
      }
      return { code: "artifact.refresh_failed" };
    }
    const duration = view.durationMs > 0 ? view.durationMs : Date.now() - started;
    if (!view.ok) return { code: errorCode(view) };
    if (outputFailure(loaded.definition, view.value ?? null)) return { code: "invalid_output" };
    const limit = snapshotShapeLimit(view.value ?? null);
    if (limit === "depth") return { code: "artifact.refresh_failed" };
    if (limit === "nodes" || snapshotSerializedTooLarge(view.value ?? null)) {
      return { code: "artifact.snapshot_too_large" };
    }
    const value = scrubSnapshotValue(view.value ?? null);
    const valueJson = JSON.stringify(value);
    if (Buffer.byteLength(valueJson, "utf8") > LIVE_SNAPSHOT_MAX_BYTES) return { code: "artifact.snapshot_too_large" };
    return { valueJson, duration };
  } catch {
    return { code: "artifact.refresh_failed" };
  }
}
