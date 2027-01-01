import type { OwnerScope } from "../owner/ownerScope.js";
import type { LiveBinding } from "./manifest.js";
import type { ArtifactOwner } from "./owners.js";
import type { ArtifactExpiredReason, ArtifactRow, ArtifactStatus } from "./record.js";

/**
 * Artifact rows behind one interface. Every method is async and takes the owner scope first.
 * (An artifact also has an *artifact* owner, a stage, an agent or the Guide: those are
 * `ArtifactOwner` and appear as `artifactOwner`.)
 *
 * Only storage lives behind the port. Validation, key rules, cursors and retention decisions stay in
 * `src/artifacts/` and call it. The rules a store applies to its own rows (which live snapshots a
 * version keeps, the live status, project and owner matching, search terms) are pure functions
 * exported from `stageflow/kernel`, so a store outside Core calls them rather than copying them.
 *
 * Facts that belong to other stores are inputs, never reads of another store's tables:
 * - Run status: `listIndexedRepairBatch` returns rows of every run, and its caller reads run
 *   status from the run store.
 * - Eval-session membership: a store learns which sessions are eval sessions from whoever builds
 *   it (`MemoryArtifactStore`'s `isEvalSession`; the conformance harness's `markEvalSession`).
 *   Core's `SqliteArtifactStore` is the one exception: it shares a database with the agent store
 *   and reads `agent_sessions.source` in SQL, so list and search paging stay in one query.
 */

export type ArtifactListSort = "updated" | "title" | "size";
export type ArtifactListOrder = "asc" | "desc";

/**
 * A parsed `owner` filter: one artifact owner, or a substring of the row's owner columns
 * (`ownerSubstringText`: the columns space-joined, plus `guide` for the Guide; not the owner key).
 * The substring ignores the case of A to Z only, as `ownerSubstringMatches` does: `É` and `é` differ.
 */
export type ArtifactOwnerFilter = { mode: "owner"; owner: ArtifactOwner } | { mode: "substring"; value: string };

/**
 * What a list or a search narrows by. Deleted and hidden rows are always excluded, and so are rows
 * whose `source_session_id` is an eval session.
 */
export type ArtifactListFilter = {
  projectId?: string;
  status?: ArtifactStatus;
  /** A full kind (`static.markdown`) or a family (`static`, matches `static.*`). Case-insensitive. */
  kind?: string;
  owner?: ArtifactOwnerFilter;
  tag?: string;
  live?: boolean;
  /** `project` (default) lists project artifacts, `session` lists session artifacts. */
  scope?: "project" | "session";
};

/** One keyset page. The cursor holds the last row's sort value and key. Rows come back in order. */
export type ArtifactPageQuery = ArtifactListFilter & {
  sort: ArtifactListSort;
  order: ArtifactListOrder;
  cursor?: { primary: string | number; key: string };
  limit: number;
};

export type ArtifactSearchQuery = ArtifactListFilter & {
  /** Raw text, parsed into terms by `artifactSearchTerms`. See `ArtifactStorePort.search`. */
  text: string;
  limit: number;
  offset: number;
};

/** Hits in the store's rank order, and how many rows matched in all (not just this page). */
export type ArtifactSearchPage = { rows: ArtifactRow[]; total: number };

/** A row of the version list, newest first. */
export type ArtifactVersionSummaryRow = {
  version: number;
  size_bytes: number | null;
  content_hash: string | null;
  created_at: string;
  pinned: boolean;
  manifest_json: string | null;
};

export type ArtifactVersionRow = {
  version: number;
  storage: string | null;
  relative_path: string | null;
  content_hash: string | null;
  content_type: string | null;
  size_bytes: number | null;
  manifest_json: string | null;
  source_run_id: string | null;
  source_stage_id: string | null;
  source_attempt: number | null;
};

/** Where an indexed artifact's current file lives. */
export type ArtifactContentRow = {
  kind: string;
  source_run_id: string | null;
  source_stage_id: string | null;
  source_attempt: number | null;
  relative_path: string | null;
  content_hash: string | null;
  version_run_id: string | null;
  version_stage_id: string | null;
  version_attempt: number | null;
};

export type ArtifactSnapshotRow = {
  binding_id: string;
  args_hash: string;
  value_json: string | null;
  fetched_at: string;
  duration_ms: number;
  status: string;
  error_code: string | null;
};

/** An artifact created in a session. Carries only what the public chat needs. */
export type SessionArtifactRow = {
  key: string;
  id: string;
  title: string;
  kind: string;
  current_version: number;
  status: string;
  expires_at: string | null;
  owner_kind: string;
  owner_agent: string | null;
  owner_pipeline: string | null;
  owner_stage: string | null;
  source_session_id: string | null;
};

/** What the approval and revoke paths need to know about an artifact before they act. */
export type ArtifactHeadRow = {
  hidden: number;
  deleted_at: string | null;
  kind: string;
  current_version: number;
};

export type OriginApprovalRow = {
  artifact_key: string;
  origins_hash: string;
  origins_json: string;
  approved_at: string;
  approved_by: "console" | "cli" | "api";
};

/** A stored version, as the store check reads it. */
export type StoredVersionRow = {
  key: string;
  version: number;
  content_hash: string | null;
  relative_path: string | null;
  manifest_json: string | null;
};

/** Where an indexed artifact's current file should be in its run workspace. */
export type IndexedFileRow = {
  key: string;
  source_stage_id: string | null;
  source_attempt: number | null;
  relative_path: string | null;
};

export type IndexedFileKindRow = IndexedFileRow & { kind: string };

/** An available indexed row the repair sweep checks. `source_run_id` is empty when the row has none. */
export type IndexedRepairRow = IndexedFileRow & { source_run_id: string };

/** What a publish learns about the artifact it is about to replace. */
export type PublishedHeadRow = {
  origin: string;
  kind: string;
  current_version: number;
  content_hash: string | null;
  storage: string | null;
};

/** The text the search index holds for one artifact. */
export type ArtifactSearchFields = {
  title: string;
  description: string | null;
  tagsJson: string;
  summary: string | null;
  ownerText: string;
  projectRootId: string;
  kind: string;
  body: string;
};

/** The row a stage attempt leaves for each artifact it publishes. */
export type AttemptPublishInput = {
  runId: string;
  stageId: string;
  attempt: number;
  unchanged: boolean;
  createdAt: string;
  /** The run-relative file that was published (`stages/<id>/attempts/<n>/artifacts/...`). Absent for inline content. */
  path?: string;
};

/** A file of a run that was published, and the version that holds its copy. */
export type RunFileRow = {
  path: string;
  stage_id: string;
  attempt: number;
  storage_key: string;
  version: number;
  /** The file name of the version's stored content. */
  relative_path: string;
  content_hash: string | null;
  size_bytes: number | null;
};

/** Fields a publish writes to the artifact row. */
export type PublishRowFields = {
  title: string;
  description: string | null;
  tagsJson: string;
  summary: string | null;
  scope: "project" | "session";
  expiresAt: string | null;
  now: string;
};

export type PublishProvenanceFields = {
  source: string;
  sourceRunId: string | null;
  sourceStageId: string | null;
  sourceAttempt: number | null;
  sourceSessionId: string | null;
  hidden: number;
};

/** One new version of a published artifact, written with everything that must change with it. */
export type CommitVersionInput = {
  storageKey: string;
  version: number;
  id: string;
  projectRootId: string;
  /** The owner columns of a new artifact row: `owner_kind`, `owner_pipeline`, `owner_stage`, `owner_agent`. */
  ownerColumns: { owner_kind: string; owner_pipeline: string | null; owner_stage: string | null; owner_agent: string | null };
  kind: string;
  row: PublishRowFields;
  provenance: PublishProvenanceFields;
  versionRow: { contentType: string; sizeBytes: number; contentHash: string; manifestJson: string; relativePath: string };
  attempt: AttemptPublishInput | null;
  search: ArtifactSearchFields;
  /** The live bindings of the new version, or null when it is not live. Snapshots that no longer apply are dropped. */
  liveBindings: readonly LiveBinding[] | null;
  /** Test hook: fail after the rows are written, to prove nothing is kept. */
  failAfterInsert?: boolean;
};

export type VersionPruneRow = {
  version: number;
  pinned: boolean;
  storage: string | null;
  /** True when the version is the published copy of a run's file. Pruning keeps it. */
  runFile?: boolean;
};

/** One artifact version a run published or indexed, for the run's artifact list. */
export type PublishedRunRow = {
  owner_kind: string;
  owner_pipeline: string | null;
  owner_stage: string | null;
  owner_agent: string | null;
  id: string;
  title: string;
  kind: string;
  version: number;
  stage_id: string;
  manifest_json: string | null;
  storage_key: string;
};

/** One declared deliverable of a stage attempt, ready to index. */
export type IndexedWriteRow = {
  key: string;
  id: string;
  title: string;
  relative: string;
  kind: string;
  contentType: string;
  size: number;
  hash: string | null;
  body: string;
  bodyIncomplete: boolean;
};

export type StageAttemptRef = { runId: string; stageId: string; attempt: number };

/** A live artifact's row with its current manifest, as refresh and binding queries read it. */
export type LiveArtifactRow = {
  kind: string;
  owner_kind: string;
  owner_pipeline: string | null;
  owner_stage: string | null;
  owner_agent: string | null;
  project_root_id: string;
  current_version: number;
  status: string | null;
  expired_reason: string | null;
  manifest_json: string | null;
  live_status: string | null;
  last_refreshed_at: string | null;
  last_error_code: string | null;
  deleted_at: string | null;
};

/** The project a refresh was asked for. A stored row of another project counts as missing. */
export type RefreshProject = { projectRoot: string; projectId?: string };

export type RefreshWriteOutcome =
  | { kind: "missing" }
  | { kind: "superseded" }
  | { kind: "stored"; status: "fresh" | "stale" | "error"; last_refreshed_at: string | null };

/** An artifact of one owner and id in any state, as the save-card path checks for a repeat save. */
export type SavedArtifactRow = {
  id: string;
  current_version: number;
  project_root_id: string;
  title: string;
  deleted_at: string | null;
  status: string | null;
};

export type PromoteSessionOutcome = "promoted" | "not_found" | "not_session" | "expired";

export interface ArtifactStorePort {
  /** One page of the plain (no text query) list. Pass `limit + 1` to learn whether a page follows. */
  listPage(owner: OwnerScope, query: ArtifactPageQuery): Promise<ArtifactRow[]>;

  /**
   * Text search.
   *
   * Terms: `artifactSearchTerms(query.text)`. Operators (`AND`, `OR`, `NOT`, `NEAR`) are dropped and
   * at most 16 terms are kept. No terms at all gives `{ rows: [], total: 0 }`.
   *
   * Matching: a row matches when every term matches it (terms are AND-ed). A term matches a whole
   * word of the row's title, description, tags, summary, owner search text (`ownerSearchText`) or the
   * body its last write gave (`ArtifactSearchFields.body`); the last term also matches a word it is a
   * prefix of (`rep` matches `report`). The id is not searched, and neither is the middle of a word.
   * Words are runs of letters and digits, split and folded as FTS5 `unicode61 remove_diacritics 2`
   * does: `_` and most marks, such as Indic vowel signs, separate them. A term of several words
   * matches them next to each other in one field. Case and Latin accents are ignored (`cafe` matches
   * `Café`); the accents of other scripts are not (`е` does not match `ё`).
   * Core's SQLite store is looser for expired rows, and for every row while its full-text index is
   * unavailable: a term then matches anywhere in those fields (no body) or in the id, ignoring the
   * case of A to Z only: accents and the case of other letters count.
   *
   * Filters are the same as `listPage`. `total` counts every match; `rows` is the page at `offset`.
   *
   * Ranking is the store's: SQLite ranks by full-text score, the in-memory store by recency. The
   * order must be stable across pages, so that consecutive pages neither repeat nor skip a row.
   */
  search(owner: OwnerScope, query: ArtifactSearchQuery): Promise<ArtifactSearchPage>;

  /** Rows of one artifact owner and id, one per project, ordered by project. */
  findArtifacts(
    owner: OwnerScope,
    query: { artifactOwner: ArtifactOwner; id: string; projectId?: string },
  ): Promise<ArtifactRow[]>;

  /** The current file location of one artifact, or undefined when it is gone, hidden or elsewhere. */
  locateContent(
    owner: OwnerScope,
    query: { artifactOwner: ArtifactOwner; id: string; projectId: string },
  ): Promise<ArtifactContentRow | undefined>;

  /** Versions of one storage key, newest first. */
  listVersions(owner: OwnerScope, storageKey: string): Promise<ArtifactVersionSummaryRow[]>;
  getVersion(owner: OwnerScope, storageKey: string, version: number): Promise<ArtifactVersionRow | undefined>;

  /** Snapshot rows of one storage key, ordered by binding and args hash. */
  listSnapshots(owner: OwnerScope, storageKey: string): Promise<ArtifactSnapshotRow[]>;

  /** When the origins with this hash were approved for the key, if they were. */
  getOriginApproval(owner: OwnerScope, storageKey: string, hash: string): Promise<{ approvedAt: string } | undefined>;

  /**
   * Non-deleted artifact rows. Zero when the store has no artifact tables yet. Core does not use this for
   * published-artifact inventory; that uses `listStoredVersions` instead.
   * @deprecated Prefer `listStoredVersions` for store-backed counts.
   */
  countArtifacts(owner: OwnerScope): Promise<number>;

  /**
   * Non-deleted indexed stage artifacts (`origin = 'indexed'`). When omitted, Core reports zero indexed
   * artifacts in inventory and health.
   */
  countIndexedArtifacts?(owner: OwnerScope): Promise<number>;

  /** Every version whose content lives in the artifact store (not in a run workspace). */
  listStoredVersions(owner: OwnerScope): Promise<StoredVersionRow[]>;

  /**
   * Rebuilds up to `limit` search entries from the repair queue (the store's own batch size when
   * omitted). Bodies of indexed artifacts are read from run workspaces through `workspaceDirForRun`.
   * Returns how many entries it examined. A store with no search index returns 0.
   */
  reindexDirty(owner: OwnerScope, options?: { limit?: number; workspaceDirForRun?: (runId: string) => string }): Promise<number>;

  /** Artifacts waiting for a search index repair. Zero for a store with no search index. */
  countPendingSearch(owner: OwnerScope): Promise<number>;

  /** Sets the purge time of the run's indexed artifacts that have none. */
  stampIndexedExpiry(owner: OwnerScope, runId: string, expiresAt: string): Promise<void>;

  /**
   * Expires the run's available indexed artifacts and drops them from search. With `run_deleted` or `run_purged`
   * it also forgets the run's published files (`listRunFiles`), so pruning can drop those versions.
   */
  expireIndexedRun(owner: OwnerScope, runId: string, reason: ArtifactExpiredReason, now: string): Promise<void>;

  /** The run's available indexed artifacts, with their current file path. */
  listAvailableIndexed(owner: OwnerScope, runId: string): Promise<IndexedFileRow[]>;

  /** Expires these keys when they are available and indexed, and drops them from search. */
  expireIndexedKeys(owner: OwnerScope, keys: readonly string[], reason: ArtifactExpiredReason, now: string): Promise<void>;

  /** Rows among these keys that were expired as slimmed, with their kind and file path. */
  listSlimmedIndexed(owner: OwnerScope, keys: readonly string[]): Promise<IndexedFileKindRow[]>;

  /** Makes these slimmed rows available again and reindexes each with its search body, in one step. */
  restoreSlimmedIndexed(owner: OwnerScope, keys: readonly string[], bodies: ReadonlyMap<string, string>): Promise<void>;

  /**
   * A page of available indexed rows, in key order after `afterKey`. Rows of every run, whatever its
   * status: the caller reads each run's status from the run store (`RunStore.readRunIdentity`) and
   * skips rows of runs still going. The store never reads the run table.
   */
  listIndexedRepairBatch(owner: OwnerScope, afterKey: string, limit: number): Promise<IndexedRepairRow[]>;

  /** The head of one storage key as a publish sees it, or undefined for a new artifact. */
  getPublishedHead(owner: OwnerScope, storageKey: string): Promise<PublishedHeadRow | undefined>;

  /** Highest version number written for the key, 0 when none. */
  maxVersion(owner: OwnerScope, storageKey: string): Promise<number>;

  hasVersion(owner: OwnerScope, storageKey: string, version: number): Promise<boolean>;

  /**
   * A republish of identical content: updates the row's title, tags, scope and expiry, clears
   * expiry state, records the attempt, and refreshes search, in one step.
   */
  republishUnchanged(
    owner: OwnerScope,
    input: { storageKey: string; row: PublishRowFields; attempt: AttemptPublishInput | null; version: number; search: ArtifactSearchFields },
  ): Promise<void>;

  /**
   * Writes one new version: the artifact row (inserted or updated), the version row, the attempt
   * row, the search entry and the live snapshot reconcile, all or nothing. Throws an error with
   * code `ARTIFACT_VERSION_CONFLICT` when the version number is taken.
   */
  commitVersion(owner: OwnerScope, input: CommitVersionInput): Promise<void>;

  /** Versions of a key with the facts pruning decides on, newest first. */
  listVersionsForPrune(owner: OwnerScope, storageKey: string): Promise<VersionPruneRow[]>;

  deleteVersionRow(owner: OwnerScope, storageKey: string, version: number): Promise<void>;

  /** Storage keys (or legacy bare ids) a stage attempt published, in key order. */
  listAttemptPublishKeys(owner: OwnerScope, attempt: StageAttemptRef): Promise<string[]>;

  /** Whether any of these storage keys has an artifact row. */
  hasArtifactKey(owner: OwnerScope, keys: readonly string[]): Promise<boolean>;

  /**
   * Versions a run published, plus versions its attempts recorded. `run` is the run's project and
   * pipeline, used to match legacy attempt rows that hold a bare id; undefined when the run is gone.
   */
  listPublishedForRun(
    owner: OwnerScope,
    input: { runId: string; run: { projectRoot: string | null; pipelineId: string } | undefined },
  ): Promise<PublishedRunRow[]>;

  /**
   * The published files of one run, ordered by path: one row per path, its latest publish. A publish records one
   * when `AttemptPublishInput.path` is set, unchanged republishes included. Rows go with their version, their
   * artifact, or `expireIndexedRun` with `run_deleted` or `run_purged`. Hidden (eval) artifacts are listed.
   * Optional so that a store written before it still loads; without it a run's files open only from its
   * workspace. The conformance suite requires it.
   */
  listRunFiles?(owner: OwnerScope, runId: string): Promise<RunFileRow[]>;

  /** Removes the indexed artifacts of one stage attempt and their search, snapshots and approvals. */
  clearIndexedAttempt(owner: OwnerScope, attempt: StageAttemptRef): Promise<void>;

  /**
   * Indexes a stage attempt's declared deliverables in one step: writes each row and its version 1
   * (a newer attempt of the same stage wins), refreshes search, and removes indexed rows of this or
   * an earlier attempt that are no longer declared.
   */
  writeIndexedAttempt(
    owner: OwnerScope,
    input: StageAttemptRef & { rows: readonly IndexedWriteRow[]; pipelineId: string; projectId: string; now: string; expiresAt: string | null },
  ): Promise<void>;

  /** A live artifact's row and current manifest, deleted rows included. */
  getLiveRow(owner: OwnerScope, storageKey: string): Promise<LiveArtifactRow | undefined>;

  /** One snapshot row, or undefined. */
  getSnapshot(owner: OwnerScope, storageKey: string, bindingId: string, argsHash: string): Promise<ArtifactSnapshotRow | undefined>;

  /** Marks a refresh as running: live status `refreshing`, last error cleared. */
  markRefreshing(owner: OwnerScope, storageKey: string, now: string): Promise<void>;

  /**
   * Stores a refresh's results in one step, unless the artifact was deleted, moved project, or got a
   * new version since the refresh started. Sets the live status from the snapshots that now exist.
   */
  storeRefresh(
    owner: OwnerScope,
    storageKey: string,
    input: {
      project: RefreshProject;
      startedVersion: number;
      fetchedAt: string;
      results: ReadonlyArray<{ bindingId: string; argsHash: string; valueJson: string; durationMs: number }>;
      bindings: readonly LiveBinding[];
      failed: boolean;
      lastErrorCode: string | null;
    },
  ): Promise<RefreshWriteOutcome>;

  /** Ends a refresh that did not finish: a `refreshing` status becomes stale or error. */
  forceRefreshTerminal(owner: OwnerScope, storageKey: string): Promise<void>;

  /**
   * Ends refreshes left `refreshing` by a crash. `startup` takes every one. `sweep` takes only those
   * not updated since `staleBefore` and not in `heldKeys`. Returns how many changed.
   */
  recoverRefreshing(
    owner: OwnerScope,
    input: { scope: "startup" } | { scope: "sweep"; staleBefore: string; heldKeys: readonly string[] },
  ): Promise<number>;

  /**
   * Stores one variant snapshot (non-default arguments) in one step, evicting the oldest variant
   * of the binding past `variantCap`. Same missing and superseded rules as `storeRefresh`.
   */
  storeVariantSnapshot(
    owner: OwnerScope,
    storageKey: string,
    input: {
      project: RefreshProject;
      startedVersion: number;
      bindingId: string;
      defaultArgsHash: string;
      argsHash: string;
      valueJson: string;
      durationMs: number;
      fetchedAt: string;
      variantCap: number;
    },
  ): Promise<"stored" | "missing" | "superseded">;

  /**
   * The row of this artifact owner and id in any project, deleted or not, preferring one that is
   * not deleted. Hidden and eval rows count too.
   */
  findSavedArtifact(owner: OwnerScope, query: { artifactOwner: ArtifactOwner; id: string }): Promise<SavedArtifactRow | undefined>;

  /** Hidden, deleted-state, kind and current version of one storage key. */
  getArtifactHead(owner: OwnerScope, storageKey: string): Promise<ArtifactHeadRow | undefined>;

  /** Every approval of the key, newest first. */
  listOriginApprovals(owner: OwnerScope, storageKey: string): Promise<OriginApprovalRow[]>;

  /**
   * Records an approval (a repeat replaces the earlier one) and keeps only the newest `cap`
   * approvals of the key, in one step.
   */
  approveOrigins(
    owner: OwnerScope,
    input: { storageKey: string; hash: string; originsJson: string; approvedAt: string; by: OriginApprovalRow["approved_by"]; cap: number },
  ): Promise<void>;

  /** Removes one approval, or every approval of the key when no hash is given. Returns how many went. */
  revokeOrigins(owner: OwnerScope, storageKey: string, hash?: string): Promise<number>;

  /** Session artifacts of this session that count against its cap: not deleted and still available. */
  countSessionArtifacts(owner: OwnerScope, sessionId: string): Promise<number>;

  /** The rows of this id created in this session, not deleted and not hidden. */
  listSessionArtifacts(owner: OwnerScope, sessionId: string, id: string): Promise<SessionArtifactRow[]>;

  /** Turns a session artifact into a project artifact with no expiry. */
  promoteSessionArtifact(owner: OwnerScope, storageKey: string, now: string): Promise<PromoteSessionOutcome>;

  /** Marks due session artifacts expired and drops them from search. Returns how many. */
  expireDueSessionArtifacts(owner: OwnerScope, now: string): Promise<number>;

  /** Storage keys of the session artifacts created in any of these sessions. */
  listSessionArtifactKeys(owner: OwnerScope, sessionIds: readonly string[]): Promise<string[]>;

  /**
   * Deletes one artifact's rows (versions, snapshots, approvals, search, and by default attempt
   * publishes) in one step. A delete by the owner keeps the attempt publishes.
   */
  deleteArtifactRows(owner: OwnerScope, storageKey: string, options?: { keepAttemptPublishes?: boolean }): Promise<void>;
}
