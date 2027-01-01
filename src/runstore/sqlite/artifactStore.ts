import type Database from "better-sqlite3";
import { asciiLowerCase, ownerMatchSql, ownerSearchTextSql, ownerSubstringSql, type ArtifactOwner } from "../../artifacts/owners.js";
import type { ArtifactExpiredReason, ArtifactRow } from "../../artifacts/record.js";
import {
  ARTIFACT_SEARCH_BM25,
  artifactSearchOwnerText,
  artifactSearchTerms,
  ftsMatchExpression,
} from "../../artifacts/search.js";
import {
  artifactFtsReady,
  artifactSearchQueryFailsForTests,
  noteArtifactFtsQueryFailed,
  syncArtifactSearch,
  reindexArtifactSearchKey,
  unindexArtifactSearch,
  repairDirtyArtifactSearch,
} from "./artifactSearchIndex.js";
import { artifactScopePredicate, EVAL_SESSION_ARTIFACT_EXCLUSION } from "../../artifacts/scopeSql.js";
import type {
  ArtifactContentRow,
  ArtifactHeadRow,
  IndexedFileKindRow,
  IndexedFileRow,
  IndexedRepairRow,
  ArtifactListFilter,
  SavedArtifactRow,
  LiveArtifactRow,
  RefreshProject,
  RefreshWriteOutcome,
  IndexedWriteRow,
  PublishedRunRow,
  StageAttemptRef,
  ArtifactSearchFields,
  AttemptPublishInput,
  CommitVersionInput,
  PublishedHeadRow,
  PublishRowFields,
  VersionPruneRow,
  RunFileRow,
  ArtifactListOrder,
  ArtifactListSort,
  ArtifactOwnerFilter,
  ArtifactPageQuery,
  ArtifactSearchPage,
  ArtifactSearchQuery,
  ArtifactSnapshotRow,
  ArtifactStorePort,
  ArtifactVersionRow,
  ArtifactVersionSummaryRow,
  OriginApprovalRow,
  PromoteSessionOutcome,
  SessionArtifactRow,
  StoredVersionRow,
} from "../../artifacts/storePort.js";
import { loadStoredLiveBindings } from "../../artifacts/htmlManifest.js";
import type { LiveBinding } from "../../artifacts/manifest.js";
import { liveRefreshState, pairKey, reconcileLiveSnapshots } from "../../artifacts/liveSnapshots.js";
import { storedProjectMatches } from "../../artifacts/projectIdentity.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { SqliteAgentStore } from "./agentStore.js";
import type { RunIdentity } from "../port.js";
import { readRunIdentityRow } from "./runIdentity.js";

const SELECT_COLS = `
  a.key, a.owner_kind, a.owner_pipeline, a.owner_stage, a.owner_agent, a.project_root_id,
  a.id, a.title, a.description, a.tags_json, a.summary, a.kind, a.origin, a.current_version,
  a.source_run_id, a.source_stage_id, a.source_attempt, a.source_session_id, a.hidden, a.scope,
  a.expires_at, a.status, a.expired_at, a.expired_reason, a.created_at, a.updated_at, a.deleted_at,
  a.live_status, a.last_refreshed_at, a.last_error_code,
  v.content_type, v.size_bytes, v.manifest_json
`;

/** The current version joins on its owner too, so one owner's version never decorates another's row. */
const FROM = `
  FROM artifacts a
  LEFT JOIN artifact_versions v
    ON v.key = a.key AND v.version = a.current_version AND v.owner_scope = a.owner_scope
`;

type Params = Record<string, string | number | null>;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function sortPrimaryExpr(sort: ArtifactListSort): string {
  if (sort === "updated") return "a.updated_at";
  if (sort === "title") return "a.title COLLATE NOCASE";
  return "COALESCE(v.size_bytes, -1)";
}

function cursorPredicate(sort: ArtifactListSort, order: ArtifactListOrder): string {
  const column = sortPrimaryExpr(sort);
  const bound = sort === "title" ? "@cursor_primary COLLATE NOCASE" : "@cursor_primary";
  const direction = order === "desc" ? "<" : ">";
  return `(
           @cursor_primary IS NULL
           OR ${column} ${direction} ${bound}
           OR (${column} = ${bound} AND a.key > @cursor_key)
         )`;
}

function orderByClause(sort: ArtifactListSort, order: ArtifactListOrder): string {
  return `ORDER BY ${sortPrimaryExpr(sort)} ${order === "asc" ? "ASC" : "DESC"}, a.key ASC`;
}

function ownerFilterSql(filter: ArtifactOwnerFilter | undefined): { sql: string | null; params: Params } {
  if (filter?.mode === "owner") return ownerMatchSql(filter.owner, { alias: "a", paramPrefix: "owner_" });
  if (filter?.mode === "substring") return { sql: ownerSubstringSql("a", "owner_sub"), params: { owner_sub: filter.value } };
  return { sql: null, params: {} };
}

/** The `WHERE` parts and parameters every list and search shares. Always owner-scoped. */
function filterParts(owner: OwnerScope, filter: ArtifactListFilter): { parts: string[]; params: Params } {
  let kindPattern: string | null = null;
  if (filter.kind !== undefined) {
    const literal = escapeLike(filter.kind);
    kindPattern = filter.kind.includes(".") ? literal : `${literal}.%`;
  }
  const parts = [
    "a.owner_scope = @owner_scope",
    "a.deleted_at IS NULL",
    "a.hidden = 0",
    "(@project IS NULL OR a.project_root_id = @project)",
    "(@status IS NULL OR a.status = @status)",
    "(@kind_pattern IS NULL OR a.kind LIKE @kind_pattern ESCAPE '\\')",
    "(@live IS NULL OR (@live = 1 AND a.kind LIKE 'live.%') OR (@live = 0 AND a.kind NOT LIKE 'live.%'))",
    "(@tag IS NULL OR EXISTS (SELECT 1 FROM json_each(a.tags_json) je WHERE je.value = @tag))",
    artifactScopePredicate(filter.scope),
    EVAL_SESSION_ARTIFACT_EXCLUSION,
  ];
  const ownerSql = ownerFilterSql(filter.owner);
  if (ownerSql.sql) parts.push(ownerSql.sql);
  return {
    parts,
    params: {
      owner_scope: owner.id,
      project: filter.projectId ?? null,
      status: filter.status ?? null,
      kind_pattern: kindPattern,
      live: filter.live === true ? 1 : filter.live === false ? 0 : null,
      tag: filter.tag ?? null,
      ...ownerSql.params,
    },
  };
}

/** Artifact rows in SQLite. The only place that runs SQL on the artifact tables for reads and session scope. */
export class SqliteArtifactStore implements ArtifactStorePort {
  constructor(private readonly db: Database.Database) {}

  async listPage(owner: OwnerScope, query: ArtifactPageQuery): Promise<ArtifactRow[]> {
    const { parts, params } = filterParts(owner, query);
    parts.push(cursorPredicate(query.sort, query.order));
    return this.db
      .prepare(
        `SELECT ${SELECT_COLS} ${FROM}
         WHERE ${parts.join("\n           AND ")}
         ${orderByClause(query.sort, query.order)}
         LIMIT @limit`,
      )
      .all({
        ...params,
        cursor_primary: query.cursor?.primary ?? null,
        cursor_key: query.cursor?.key ?? null,
        limit: query.limit,
      }) as ArtifactRow[];
  }

  async search(owner: OwnerScope, query: ArtifactSearchQuery): Promise<ArtifactSearchPage> {
    const match = ftsMatchExpression(query.text);
    if (match === null) return { rows: [], total: 0 };
    const { parts, params } = filterParts(owner, query);
    const terms = artifactSearchTerms(query.text);
    terms.forEach((term, index) => {
      params[`like_${index}`] = `%${escapeLike(asciiLowerCase(term))}%`;
    });
    const likeSql = terms
      .map(
        (_, index) => `(
           lower(a.title) LIKE @like_${index} ESCAPE '\\'
           OR lower(COALESCE(a.description, '')) LIKE @like_${index} ESCAPE '\\'
           OR lower(a.tags_json) LIKE @like_${index} ESCAPE '\\'
           OR lower(COALESCE(a.summary, '')) LIKE @like_${index} ESCAPE '\\'
           OR lower(a.id) LIKE @like_${index} ESCAPE '\\'
           OR lower(
             ${ownerSearchTextSql("a")}
           ) LIKE @like_${index} ESCAPE '\\'
         )`,
      )
      .join("\n           AND ");
    const sharedWhere = parts.join("\n         AND ");
    const paging = { limit: query.limit, offset: query.offset };

    if (artifactFtsReady(this.db)) {
      try {
        if (artifactSearchQueryFailsForTests()) throw new Error("injected fts query failure");
        const ftsParams = { ...params, match, ...paging };
        const ranked = `
          SELECT a.key AS hit_key, ${ARTIFACT_SEARCH_BM25} AS search_rank
          FROM artifacts a
          JOIN artifact_fts ON artifact_fts.key = a.key AND artifact_fts.owner_scope = a.owner_scope
          WHERE ${sharedWhere}
            AND artifact_fts MATCH @match
          UNION ALL
          SELECT a.key AS hit_key, 1000000000000000000 AS search_rank
          FROM artifacts a
          WHERE ${sharedWhere}
            AND a.status = 'expired'
            AND ${likeSql}
            AND NOT EXISTS (SELECT 1 FROM artifact_fts f WHERE f.key = a.key AND f.owner_scope = a.owner_scope)
        `;
        const total = this.db.prepare(`SELECT COUNT(*) AS n FROM (${ranked}) hits`).get(ftsParams) as { n: number };
        const rows = this.db
          .prepare(
            `SELECT ${SELECT_COLS}, hits.search_rank AS search_rank
             FROM (${ranked}) hits
             JOIN artifacts a ON a.key = hits.hit_key AND a.owner_scope = @owner_scope
             LEFT JOIN artifact_versions v
               ON v.key = a.key AND v.version = a.current_version AND v.owner_scope = a.owner_scope
             ORDER BY hits.search_rank ASC, a.key ASC
             LIMIT @limit OFFSET @offset`,
          )
          .all(ftsParams) as ArtifactRow[];
        return { rows, total: total.n };
      } catch (error) {
        noteArtifactFtsQueryFailed(error);
      }
    }
    const sqlWhere = `${sharedWhere}\n         AND ${likeSql}`;
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM artifacts a WHERE ${sqlWhere}`).get(params) as { n: number };
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLS} ${FROM}
         WHERE ${sqlWhere}
         ORDER BY a.updated_at DESC, a.key ASC
         LIMIT @limit OFFSET @offset`,
      )
      .all({ ...params, ...paging }) as ArtifactRow[];
    return { rows, total: total.n };
  }

  async findArtifacts(
    owner: OwnerScope,
    query: { artifactOwner: ArtifactOwner; id: string; projectId?: string },
  ): Promise<ArtifactRow[]> {
    const match = ownerMatchSql(query.artifactOwner, { alias: "a" });
    return this.db
      .prepare(
        `SELECT ${SELECT_COLS} ${FROM}
         WHERE a.owner_scope = @owner_scope
           AND a.deleted_at IS NULL AND a.hidden = 0 AND a.id = @id AND ${match.sql}
           AND (@project IS NULL OR a.project_root_id = @project)
           AND ${EVAL_SESSION_ARTIFACT_EXCLUSION}
         ORDER BY a.project_root_id ASC`,
      )
      .all({ owner_scope: owner.id, id: query.id, ...match.params, project: query.projectId ?? null }) as ArtifactRow[];
  }

  async locateContent(
    owner: OwnerScope,
    query: { artifactOwner: ArtifactOwner; id: string; projectId: string },
  ): Promise<ArtifactContentRow | undefined> {
    const match = ownerMatchSql(query.artifactOwner, { alias: "a" });
    return this.db
      .prepare(
        `SELECT a.kind, a.source_run_id, a.source_stage_id, a.source_attempt,
                v.relative_path, v.content_hash,
                v.source_run_id AS version_run_id,
                v.source_stage_id AS version_stage_id,
                v.source_attempt AS version_attempt
         ${FROM}
         WHERE a.owner_scope = @owner_scope
           AND a.deleted_at IS NULL AND a.hidden = 0 AND a.id = @id
           AND a.project_root_id = @project
           AND ${match.sql}`,
      )
      .get({ owner_scope: owner.id, id: query.id, project: query.projectId, ...match.params }) as
      | ArtifactContentRow
      | undefined;
  }

  async listVersions(owner: OwnerScope, storageKey: string): Promise<ArtifactVersionSummaryRow[]> {
    const rows = this.db
      .prepare(
        `SELECT version, size_bytes, content_hash, created_at, pinned, manifest_json
         FROM artifact_versions
         WHERE owner_scope = ? AND key = ?
         ORDER BY version DESC`,
      )
      .all(owner.id, storageKey) as Array<Omit<ArtifactVersionSummaryRow, "pinned"> & { pinned: number }>;
    return rows.map((row) => ({ ...row, pinned: row.pinned === 1 }));
  }

  async getVersion(owner: OwnerScope, storageKey: string, version: number): Promise<ArtifactVersionRow | undefined> {
    return this.db
      .prepare(
        `SELECT version, storage, relative_path, content_hash, content_type, size_bytes, manifest_json,
                source_run_id, source_stage_id, source_attempt
         FROM artifact_versions
         WHERE owner_scope = ? AND key = ? AND version = ?`,
      )
      .get(owner.id, storageKey, version) as ArtifactVersionRow | undefined;
  }

  async listSnapshots(owner: OwnerScope, storageKey: string): Promise<ArtifactSnapshotRow[]> {
    return this.db
      .prepare(
        `SELECT binding_id, args_hash, value_json, fetched_at, duration_ms, status, error_code
         FROM artifact_snapshots
         WHERE owner_scope = ? AND artifact_key = ?
         ORDER BY binding_id ASC, args_hash ASC`,
      )
      .all(owner.id, storageKey) as ArtifactSnapshotRow[];
  }

  async getOriginApproval(owner: OwnerScope, storageKey: string, hash: string): Promise<{ approvedAt: string } | undefined> {
    const row = this.db
      .prepare(
        `SELECT approved_at FROM artifact_origin_approvals
         WHERE owner_scope = ? AND artifact_key = ? AND origins_hash = ?`,
      )
      .get(owner.id, storageKey, hash) as { approved_at: string } | undefined;
    return row === undefined ? undefined : { approvedAt: row.approved_at };
  }

  private chunks(keys: readonly string[]): string[][] {
    const out: string[][] = [];
    for (let offset = 0; offset < keys.length; offset += 80) out.push(keys.slice(offset, offset + 80));
    return out;
  }

  async stampIndexedExpiry(owner: OwnerScope, runId: string, expiresAt: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE artifacts
         SET expires_at = @expires
         WHERE owner_scope = @owner_scope AND origin = 'indexed'
           AND source_run_id = @run_id AND expires_at IS NULL AND deleted_at IS NULL`,
      )
      .run({ expires: expiresAt, run_id: runId, owner_scope: owner.id });
  }

  async expireIndexedRun(owner: OwnerScope, runId: string, reason: ArtifactExpiredReason, now: string): Promise<void> {
    this.db.transaction(() => {
      const keys = this.db
        .prepare(
          `SELECT key FROM artifacts
           WHERE owner_scope = ? AND origin = 'indexed' AND source_run_id = ?
             AND status = 'available' AND deleted_at IS NULL`,
        )
        .all(owner.id, runId) as { key: string }[];
      this.db
        .prepare(
          `UPDATE artifacts
           SET status = 'expired',
               expired_at = COALESCE(expired_at, @now),
               expired_reason = COALESCE(expired_reason, @reason)
           WHERE owner_scope = @owner_scope AND origin = 'indexed' AND source_run_id = @run_id
             AND status = 'available' AND deleted_at IS NULL`,
        )
        .run({ run_id: runId, reason, now, owner_scope: owner.id });
      for (const row of keys) unindexArtifactSearch(this.db, row.key, owner.id);
      if (reason === "run_deleted" || reason === "run_purged") {
        this.db.prepare(`DELETE FROM artifact_run_files WHERE owner_scope = ? AND run_id = ?`).run(owner.id, runId);
      }
    })();
  }

  async listAvailableIndexed(owner: OwnerScope, runId: string): Promise<IndexedFileRow[]> {
    return this.db
      .prepare(
        `SELECT a.key, a.source_stage_id, a.source_attempt, v.relative_path
         ${FROM}
         WHERE a.owner_scope = ? AND a.origin = 'indexed' AND a.source_run_id = ?
           AND a.status = 'available' AND a.deleted_at IS NULL`,
      )
      .all(owner.id, runId) as IndexedFileRow[];
  }

  async expireIndexedKeys(
    owner: OwnerScope,
    keys: readonly string[],
    reason: ArtifactExpiredReason,
    now: string,
  ): Promise<void> {
    for (const slice of this.chunks(keys)) {
      const params: Record<string, string> = { now, reason, owner_scope: owner.id };
      slice.forEach((key, index) => {
        params[`k${index}`] = key;
      });
      const names = slice.map((_, index) => `@k${index}`).join(", ");
      this.db.transaction(() => {
        const hit = this.db
          .prepare(
            `SELECT key FROM artifacts
             WHERE owner_scope = @owner_scope AND key IN (${names})
               AND origin = 'indexed' AND status = 'available' AND deleted_at IS NULL`,
          )
          .all(params) as { key: string }[];
        this.db
          .prepare(
            `UPDATE artifacts
             SET status = 'expired',
                 expired_at = COALESCE(expired_at, @now),
                 expired_reason = COALESCE(expired_reason, @reason)
             WHERE owner_scope = @owner_scope AND key IN (${names})
               AND origin = 'indexed' AND status = 'available' AND deleted_at IS NULL`,
          )
          .run(params);
        for (const row of hit) unindexArtifactSearch(this.db, row.key, owner.id);
      })();
    }
  }

  async listSlimmedIndexed(owner: OwnerScope, keys: readonly string[]): Promise<IndexedFileKindRow[]> {
    const lookup = this.db.prepare(
      `SELECT a.key, a.kind, a.source_stage_id, a.source_attempt, v.relative_path
       ${FROM}
       WHERE a.owner_scope = ? AND a.key = ?
         AND a.status = 'expired' AND a.expired_reason = 'run_slimmed' AND a.deleted_at IS NULL`,
    );
    const rows: IndexedFileKindRow[] = [];
    for (const key of keys) {
      const row = lookup.get(owner.id, key) as IndexedFileKindRow | undefined;
      if (row !== undefined) rows.push(row);
    }
    return rows;
  }

  async restoreSlimmedIndexed(owner: OwnerScope, keys: readonly string[], bodies: ReadonlyMap<string, string>): Promise<void> {
    this.db.transaction(() => {
      for (const slice of this.chunks(keys)) {
        const params: Record<string, string> = { owner_scope: owner.id };
        slice.forEach((key, index) => {
          params[`k${index}`] = key;
        });
        const names = slice.map((_, index) => `@k${index}`).join(", ");
        this.db
          .prepare(
            `UPDATE artifacts
             SET status = 'available', expired_at = NULL, expired_reason = NULL
             WHERE owner_scope = @owner_scope AND key IN (${names})
               AND origin = 'indexed' AND status = 'expired' AND expired_reason = 'run_slimmed'
               AND deleted_at IS NULL`,
          )
          .run(params);
      }
      for (const key of keys) reindexArtifactSearchKey(this.db, key, bodies.get(key) ?? "", owner.id);
    })();
  }

  async listIndexedRepairBatch(owner: OwnerScope, afterKey: string, limit: number): Promise<IndexedRepairRow[]> {
    return this.db
      .prepare(
        `SELECT a.key, COALESCE(a.source_run_id, '') AS source_run_id, a.source_stage_id, a.source_attempt, v.relative_path
         FROM artifacts a
         LEFT JOIN artifact_versions v
           ON v.key = a.key AND v.version = a.current_version AND v.owner_scope = a.owner_scope
         WHERE a.owner_scope = ? AND a.origin = 'indexed' AND a.status = 'available' AND a.deleted_at IS NULL
           AND a.key > ?
         ORDER BY a.key ASC
         LIMIT ?`,
      )
      .all(owner.id, afterKey, limit) as IndexedRepairRow[];
  }

  private hasTable(name: string): boolean {
    return (
      this.db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as
        | { ok: number }
        | undefined
    )?.ok === 1;
  }

  async countArtifacts(owner: OwnerScope): Promise<number> {
    if (!this.hasTable("artifacts")) return 0;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE owner_scope = ? AND deleted_at IS NULL`)
      .get(owner.id) as { c: number };
    return row.c;
  }

  async countIndexedArtifacts(owner: OwnerScope): Promise<number> {
    if (!this.hasTable("artifacts")) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM artifacts
         WHERE owner_scope = ? AND deleted_at IS NULL AND origin = 'indexed'`,
      )
      .get(owner.id) as { c: number };
    return row.c;
  }

  async listStoredVersions(owner: OwnerScope): Promise<StoredVersionRow[]> {
    if (!this.hasTable("artifact_versions")) return [];
    return this.db
      .prepare(
        `SELECT key, version, content_hash, relative_path, manifest_json
         FROM artifact_versions
         WHERE owner_scope = ? AND storage = 'store'`,
      )
      .all(owner.id) as StoredVersionRow[];
  }

  async reindexDirty(
    owner: OwnerScope,
    options?: { limit?: number; workspaceDirForRun?: (runId: string) => string },
  ): Promise<number> {
    return repairDirtyArtifactSearch(this.db, options?.workspaceDirForRun, options?.limit, undefined, owner.id);
  }

  async countPendingSearch(owner: OwnerScope): Promise<number> {
    if (!this.hasTable("artifact_search_dirty")) return 0;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM artifact_search_dirty WHERE owner_scope = ?`)
      .get(owner.id) as { n: number };
    return row.n;
  }

  async getPublishedHead(owner: OwnerScope, storageKey: string): Promise<PublishedHeadRow | undefined> {
    return this.db
      .prepare(
        `SELECT a.origin, a.kind, a.current_version, v.content_hash, v.storage
         ${FROM}
         WHERE a.owner_scope = ? AND a.key = ?`,
      )
      .get(owner.id, storageKey) as PublishedHeadRow | undefined;
  }

  async maxVersion(owner: OwnerScope, storageKey: string): Promise<number> {
    const row = this.db
      .prepare(`SELECT MAX(version) AS version FROM artifact_versions WHERE owner_scope = ? AND key = ?`)
      .get(owner.id, storageKey) as { version: number | null };
    return row.version ?? 0;
  }

  async hasVersion(owner: OwnerScope, storageKey: string, version: number): Promise<boolean> {
    return this.versionExists(owner, storageKey, version);
  }

  private versionExists(owner: OwnerScope, storageKey: string, version: number): boolean {
    return (
      this.db
        .prepare(`SELECT 1 AS ok FROM artifact_versions WHERE owner_scope = ? AND key = ? AND version = ?`)
        .get(owner.id, storageKey, version) !== undefined
    );
  }

  private recordAttempt(owner: OwnerScope, storageKey: string, version: number, attempt: AttemptPublishInput | null): void {
    if (attempt === null) return;
    if (attempt.path !== undefined) {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO artifact_run_files (owner_scope, run_id, path, stage_id, attempt, artifact_key, version)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(owner.id, attempt.runId, attempt.path, attempt.stageId, attempt.attempt, storageKey, version);
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO artifact_attempt_publishes (
           owner_scope, run_id, stage_id, attempt, artifact_key, version, unchanged, created_at
         ) VALUES (
           @owner_scope, @run_id, @stage_id, @attempt, @artifact_key, @version, @unchanged, @created_at
         )`,
      )
      .run({
        owner_scope: owner.id,
        run_id: attempt.runId,
        stage_id: attempt.stageId,
        attempt: attempt.attempt,
        artifact_key: storageKey,
        version,
        unchanged: attempt.unchanged ? 1 : 0,
        created_at: attempt.createdAt,
      });
  }

  /** Reads the row as stored, so a hidden or deleted artifact stays out of the index. */
  private syncSearch(owner: OwnerScope, storageKey: string, fields: ArtifactSearchFields): void {
    const stored = this.db
      .prepare(`SELECT hidden, status, deleted_at FROM artifacts WHERE owner_scope = ? AND key = ?`)
      .get(owner.id, storageKey) as { hidden: number; status: string | null; deleted_at: string | null } | undefined;
    syncArtifactSearch(this.db, {
      key: storageKey,
      title: fields.title,
      description: fields.description,
      tagsJson: fields.tagsJson,
      summary: fields.summary,
      ownerText: fields.ownerText,
      projectRootId: fields.projectRootId,
      kind: fields.kind,
      body: fields.body,
      hidden: stored?.hidden ?? 0,
      status: stored?.status ?? "available",
      deleted: stored?.deleted_at != null,
      ownerScope: owner.id,
    });
  }

  private snapshotMeta(owner: OwnerScope, storageKey: string): Array<Parameters<typeof liveRefreshState>[0][number]> {
    return this.db
      .prepare(
        `SELECT binding_id, args_hash, '' AS value_json, fetched_at, duration_ms, status, error_code
         FROM artifact_snapshots
         WHERE owner_scope = ? AND artifact_key = ?
         ORDER BY binding_id, args_hash`,
      )
      .all(owner.id, storageKey) as Array<Parameters<typeof liveRefreshState>[0][number]>;
  }

  /** Drops snapshots the new version no longer asks for and resets the live status to match what is left. */
  private reconcileSnapshots(owner: OwnerScope, storageKey: string, bindings: readonly LiveBinding[] | null, version: number): void {
    const previous =
      version > 1
        ? (this.db
            .prepare(`SELECT manifest_json FROM artifact_versions WHERE owner_scope = ? AND key = ? AND version = ?`)
            .get(owner.id, storageKey, version - 1) as { manifest_json: string | null } | undefined)
        : undefined;
    const snapshots = this.snapshotMeta(owner, storageKey);
    const { keep, live } = reconcileLiveSnapshots({ snapshots, bindings, previousManifestJson: previous?.manifest_json ?? null });
    const kept = new Set(keep.map((row) => pairKey(row.binding_id, row.args_hash)));
    for (const row of snapshots) {
      if (kept.has(pairKey(row.binding_id, row.args_hash))) continue;
      this.db
        .prepare(`DELETE FROM artifact_snapshots WHERE owner_scope = ? AND artifact_key = ? AND binding_id = ? AND args_hash = ?`)
        .run(owner.id, storageKey, row.binding_id, row.args_hash);
    }
    this.db
      .prepare(
        `UPDATE artifacts SET live_status = @live_status, last_error_code = @last_error_code, last_refreshed_at = @last_refreshed_at
         WHERE owner_scope = @owner_scope AND key = @key`,
      )
      .run({ owner_scope: owner.id, key: storageKey, ...live });
  }

  async republishUnchanged(
    owner: OwnerScope,
    input: { storageKey: string; row: PublishRowFields; attempt: AttemptPublishInput | null; version: number; search: ArtifactSearchFields },
  ): Promise<void> {
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE artifacts
           SET title = @title, description = @description, tags_json = @tags_json, summary = @summary,
               updated_at = @updated_at, status = 'available', scope = @scope, expires_at = @expires_at,
               expired_at = NULL, expired_reason = NULL, deleted_at = NULL
           WHERE owner_scope = @owner_scope AND key = @key`,
        )
        .run({
          owner_scope: owner.id,
          key: input.storageKey,
          title: input.row.title,
          description: input.row.description,
          tags_json: input.row.tagsJson,
          summary: input.row.summary,
          updated_at: input.row.now,
          scope: input.row.scope,
          expires_at: input.row.expiresAt,
        });
      this.recordAttempt(owner, input.storageKey, input.version, input.attempt);
      this.syncSearch(owner, input.storageKey, input.search);
    })();
  }

  async commitVersion(owner: OwnerScope, input: CommitVersionInput): Promise<void> {
    const { storageKey, version, row, provenance } = input;
    this.db
      .transaction(() => {
        if (this.versionExists(owner, storageKey, version)) {
          throw Object.assign(new Error("version already exists"), { code: "ARTIFACT_VERSION_CONFLICT" });
        }
        const exists = this.db
          .prepare(`SELECT 1 AS ok FROM artifacts WHERE owner_scope = ? AND key = ?`)
          .get(owner.id, storageKey);
        const common = {
          owner_scope: owner.id,
          key: storageKey,
          title: row.title,
          description: row.description,
          tags_json: row.tagsJson,
          summary: row.summary,
          kind: input.kind,
          version,
          source: provenance.source,
          source_run_id: provenance.sourceRunId,
          source_stage_id: provenance.sourceStageId,
          source_attempt: provenance.sourceAttempt,
          source_session_id: provenance.sourceSessionId,
          hidden: provenance.hidden,
          scope: row.scope,
          expires_at: row.expiresAt,
          updated_at: row.now,
        };
        if (exists) {
          this.db
            .prepare(
              `UPDATE artifacts
               SET title = @title, description = @description, tags_json = @tags_json, summary = @summary,
                   kind = @kind, origin = 'published', current_version = @version, source = @source,
                   source_run_id = @source_run_id, source_stage_id = @source_stage_id,
                   source_attempt = @source_attempt, source_session_id = @source_session_id,
                   hidden = @hidden, scope = @scope, updated_at = @updated_at, status = 'available',
                   expires_at = @expires_at, expired_at = NULL, expired_reason = NULL, deleted_at = NULL
               WHERE owner_scope = @owner_scope AND key = @key`,
            )
            .run(common);
        } else {
          this.db
            .prepare(
              `INSERT INTO artifacts (
                 owner_scope, key, owner_kind, owner_pipeline, owner_stage, owner_agent, project_root_id, id,
                 title, description, tags_json, summary, kind, origin, current_version,
                 source_run_id, source_stage_id, source_attempt, source_session_id, hidden, scope,
                 expires_at, created_at, updated_at, source, status
               ) VALUES (
                 @owner_scope, @key, @owner_kind, @owner_pipeline, @owner_stage, @owner_agent, @project_root_id, @id,
                 @title, @description, @tags_json, @summary, @kind, 'published', @version,
                 @source_run_id, @source_stage_id, @source_attempt, @source_session_id, @hidden, @scope,
                 @expires_at, @created_at, @updated_at, @source, 'available'
               )`,
            )
            .run({ ...common, ...input.ownerColumns, project_root_id: input.projectRootId, id: input.id, created_at: row.now });
        }
        this.db
          .prepare(
            `INSERT INTO artifact_versions (
               owner_scope, key, version, content_type, size_bytes, content_hash, manifest_json,
               source_run_id, source_stage_id, source_attempt, source_session_id,
               created_at, pinned, relative_path, storage
             ) VALUES (
               @owner_scope, @key, @version, @content_type, @size_bytes, @content_hash, @manifest_json,
               @source_run_id, @source_stage_id, @source_attempt, @source_session_id,
               @created_at, 0, @relative_path, 'store'
             )`,
          )
          .run({
            owner_scope: owner.id,
            key: storageKey,
            version,
            content_type: input.versionRow.contentType,
            size_bytes: input.versionRow.sizeBytes,
            content_hash: input.versionRow.contentHash,
            manifest_json: input.versionRow.manifestJson,
            source_run_id: provenance.sourceRunId,
            source_stage_id: provenance.sourceStageId,
            source_attempt: provenance.sourceAttempt,
            source_session_id: provenance.sourceSessionId,
            created_at: row.now,
            relative_path: input.versionRow.relativePath,
          });
        this.recordAttempt(owner, storageKey, version, input.attempt);
        this.syncSearch(owner, storageKey, input.search);
        this.reconcileSnapshots(owner, storageKey, input.liveBindings, version);
        if (input.failAfterInsert) throw new Error("injected publish version insert failure");
      })
      .immediate();
  }

  async listVersionsForPrune(owner: OwnerScope, storageKey: string): Promise<VersionPruneRow[]> {
    const rows = this.db
      .prepare(
        `SELECT v.version, v.pinned, v.storage,
                EXISTS (SELECT 1 FROM artifact_run_files f
                        WHERE f.owner_scope = v.owner_scope AND f.artifact_key = v.key AND f.version = v.version) AS run_file
         FROM artifact_versions v WHERE v.owner_scope = ? AND v.key = ? ORDER BY v.version DESC`,
      )
      .all(owner.id, storageKey) as Array<{ version: number; pinned: number; storage: string | null; run_file: number }>;
    return rows.map((row) => ({
      version: row.version,
      pinned: row.pinned === 1,
      storage: row.storage,
      ...(row.run_file === 1 ? { runFile: true } : {}),
    }));
  }

  async listRunFiles(owner: OwnerScope, runId: string): Promise<RunFileRow[]> {
    return this.db
      .prepare(
        `SELECT f.path, f.stage_id, f.attempt, f.artifact_key AS storage_key, f.version,
                v.relative_path, v.content_hash, v.size_bytes
         FROM artifact_run_files f
         JOIN artifacts a ON a.owner_scope = f.owner_scope AND a.key = f.artifact_key AND a.deleted_at IS NULL
         JOIN artifact_versions v ON v.owner_scope = f.owner_scope AND v.key = f.artifact_key AND v.version = f.version
         WHERE f.owner_scope = ? AND f.run_id = ? AND v.relative_path IS NOT NULL
         ORDER BY f.path`,
      )
      .all(owner.id, runId) as RunFileRow[];
  }

  async deleteVersionRow(owner: OwnerScope, storageKey: string, version: number): Promise<void> {
    this.db.prepare(`DELETE FROM artifact_run_files WHERE owner_scope = ? AND artifact_key = ? AND version = ?`).run(owner.id, storageKey, version);
    this.db.prepare(`DELETE FROM artifact_versions WHERE owner_scope = ? AND key = ? AND version = ?`).run(owner.id, storageKey, version);
  }

  async listAttemptPublishKeys(owner: OwnerScope, attempt: StageAttemptRef): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT artifact_key FROM artifact_attempt_publishes
         WHERE owner_scope = ? AND run_id = ? AND stage_id = ? AND attempt = ?
         ORDER BY artifact_key`,
      )
      .all(owner.id, attempt.runId, attempt.stageId, attempt.attempt) as Array<{ artifact_key: string }>;
    return rows.map((row) => row.artifact_key);
  }

  async hasArtifactKey(owner: OwnerScope, keys: readonly string[]): Promise<boolean> {
    if (keys.length === 0) return false;
    const hit = this.db
      .prepare(`SELECT 1 AS ok FROM artifacts WHERE owner_scope = ? AND key IN (${keys.map(() => "?").join(", ")})`)
      .get(owner.id, ...keys);
    return hit !== undefined;
  }

  async listPublishedForRun(
    owner: OwnerScope,
    input: { runId: string; run: { projectRoot: string | null; pipelineId: string } | undefined },
  ): Promise<PublishedRunRow[]> {
    return this.db
      .prepare(
        `SELECT owner_kind, owner_pipeline, owner_stage, owner_agent, id, title, kind, version, stage_id, manifest_json, storage_key
         FROM (
           SELECT a.owner_kind, a.owner_pipeline, a.owner_stage, a.owner_agent, a.id, a.title, a.kind,
                  v.version AS version, v.source_stage_id AS stage_id, v.manifest_json AS manifest_json,
                  a.key AS storage_key
           FROM artifact_versions v
           JOIN artifacts a ON a.key = v.key AND a.owner_scope = v.owner_scope
           WHERE v.owner_scope = @owner_scope
             AND v.source_run_id = @run
             AND v.source_stage_id IS NOT NULL
             AND a.deleted_at IS NULL
             AND a.hidden = 0
           UNION
           SELECT a.owner_kind, a.owner_pipeline, a.owner_stage, a.owner_agent, a.id, a.title, a.kind,
                  p.version AS version, p.stage_id AS stage_id, v.manifest_json AS manifest_json,
                  a.key AS storage_key
           FROM artifact_attempt_publishes p
           JOIN artifacts a ON a.owner_scope = p.owner_scope AND a.deleted_at IS NULL AND (
             a.key = p.artifact_key
             OR (
               instr(p.artifact_key, '::') = 0
               AND a.id = p.artifact_key
               AND a.owner_stage = p.stage_id
               AND @run_project IS NOT NULL
               AND a.project_root_id = @run_project
               AND a.owner_pipeline = @run_pipeline
             )
           )
           JOIN artifact_versions v ON v.key = a.key AND v.version = p.version AND v.owner_scope = a.owner_scope
           WHERE p.owner_scope = @owner_scope
             AND p.run_id = @run
             AND p.stage_id = a.owner_stage
         ) AS published
         ORDER BY stage_id, id, version`,
      )
      .all({
        owner_scope: owner.id,
        run: input.runId,
        run_project: input.run?.projectRoot ?? null,
        run_pipeline: input.run?.pipelineId ?? null,
      }) as PublishedRunRow[];
  }

  /** Deletes indexed rows matching `clause`, except `keepIds`, with their search, snapshots and approvals. */
  private deleteIndexed(owner: OwnerScope, clause: string, params: Record<string, string | number>, keepIds: readonly string[]): void {
    const keep = keepIds.length === 0 ? "" : ` AND id NOT IN (${keepIds.map((_, index) => `@keep${index}`).join(", ")})`;
    const bound: Record<string, string | number> = { ...params, owner_scope: owner.id };
    keepIds.forEach((id, index) => {
      bound[`keep${index}`] = id;
    });
    const where = `owner_scope = @owner_scope AND origin = 'indexed' AND ${clause}${keep}`;
    const keys = this.db.prepare(`SELECT key FROM artifacts WHERE ${where}`).all(bound) as { key: string }[];
    for (const row of keys) unindexArtifactSearch(this.db, row.key, owner.id);
    for (const slice of this.chunks(keys.map((row) => row.key))) {
      const names = slice.map((_, index) => `@k${index}`).join(", ");
      const keyParams: Record<string, string> = { owner_scope: owner.id };
      slice.forEach((key, index) => {
        keyParams[`k${index}`] = key;
      });
      this.db.prepare(`DELETE FROM artifact_snapshots WHERE owner_scope = @owner_scope AND artifact_key IN (${names})`).run(keyParams);
      this.db.prepare(`DELETE FROM artifact_origin_approvals WHERE owner_scope = @owner_scope AND artifact_key IN (${names})`).run(keyParams);
    }
    this.db.prepare(`DELETE FROM artifacts WHERE ${where}`).run(bound);
  }

  async clearIndexedAttempt(owner: OwnerScope, attempt: StageAttemptRef): Promise<void> {
    this.db.transaction(() => {
      this.deleteIndexed(
        owner,
        `source_run_id = @run_id AND source_stage_id = @stage_id AND source_attempt = @attempt`,
        { run_id: attempt.runId, stage_id: attempt.stageId, attempt: attempt.attempt },
        [],
      );
    })();
  }

  async writeIndexedAttempt(
    owner: OwnerScope,
    input: StageAttemptRef & { rows: readonly IndexedWriteRow[]; pipelineId: string; projectId: string; now: string; expiresAt: string | null },
  ): Promise<void> {
    this.db.transaction(() => {
      for (const row of input.rows) this.writeIndexedRow(owner, input, row);
      const scope = { run_id: input.runId, stage_id: input.stageId, attempt: input.attempt };
      const keepIds = input.rows.map((row) => row.id);
      this.deleteIndexed(owner, `source_run_id = @run_id AND source_stage_id = @stage_id AND source_attempt = @attempt`, scope, keepIds);
      this.deleteIndexed(owner, `source_run_id = @run_id AND source_stage_id = @stage_id AND source_attempt < @attempt`, scope, keepIds);
    })();
  }

  private writeIndexedRow(
    owner: OwnerScope,
    input: StageAttemptRef & { pipelineId: string; projectId: string; now: string; expiresAt: string | null },
    row: IndexedWriteRow,
  ): void {
    this.db
      .prepare(
        `INSERT INTO artifacts (
           owner_scope, key, owner_kind, owner_pipeline, owner_stage, owner_agent, project_root_id, id,
           title, description, tags_json, summary, kind, origin, current_version,
           source_run_id, source_stage_id, source_attempt, source_session_id, hidden,
           expires_at, status, expired_at, expired_reason, created_at, updated_at, deleted_at
         ) VALUES (
           @owner_scope, @key, 'stage', @pipeline, @stage, NULL, @project, @id,
           @title, NULL, '[]', NULL, @kind, 'indexed', 1,
           @run_id, @stage_id, @attempt, NULL, 0,
           @expires_at, 'available', NULL, NULL, @now, @now, NULL
         )
         ON CONFLICT(owner_scope, key) DO UPDATE SET
           title = excluded.title,
           kind = excluded.kind,
           origin = 'indexed',
           current_version = 1,
           source_run_id = excluded.source_run_id,
           source_stage_id = excluded.source_stage_id,
           source_attempt = excluded.source_attempt,
           source_session_id = NULL,
           hidden = 0,
           expires_at = COALESCE(artifacts.expires_at, excluded.expires_at),
           status = 'available',
           expired_at = NULL,
           expired_reason = NULL,
           updated_at = excluded.updated_at,
           deleted_at = NULL
         WHERE artifacts.origin = 'indexed'
           AND (
             artifacts.source_run_id != excluded.source_run_id
             OR artifacts.source_stage_id != excluded.source_stage_id
             OR artifacts.source_attempt IS NULL
             OR artifacts.source_attempt <= excluded.source_attempt
           )`,
      )
      .run({
        owner_scope: owner.id,
        key: row.key,
        pipeline: input.pipelineId,
        stage: input.stageId,
        project: input.projectId,
        id: row.id,
        title: row.title,
        kind: row.kind,
        run_id: input.runId,
        stage_id: input.stageId,
        attempt: input.attempt,
        expires_at: input.expiresAt,
        now: input.now,
      });
    const stored = this.db
      .prepare(`SELECT origin, source_run_id, source_attempt FROM artifacts WHERE owner_scope = ? AND key = ?`)
      .get(owner.id, row.key) as { origin: string; source_run_id: string | null; source_attempt: number | null } | undefined;
    if (stored?.origin !== "indexed") return;
    if (stored.source_run_id !== input.runId || stored.source_attempt !== input.attempt) return;
    this.db
      .prepare(
        `INSERT INTO artifact_versions (
           owner_scope, key, version, content_type, size_bytes, content_hash, manifest_json, library,
           library_version, source_run_id, source_stage_id, source_attempt, source_session_id,
           created_at, pinned, relative_path
         ) VALUES (
           @owner_scope, @key, 1, @content_type, @size_bytes, @content_hash, NULL, NULL,
           NULL, @run_id, @stage_id, @attempt, NULL,
           @now, 0, @relative_path
         )
         ON CONFLICT(owner_scope, key, version) DO UPDATE SET
           content_type = excluded.content_type,
           size_bytes = excluded.size_bytes,
           content_hash = excluded.content_hash,
           source_run_id = excluded.source_run_id,
           source_stage_id = excluded.source_stage_id,
           source_attempt = excluded.source_attempt,
           relative_path = excluded.relative_path`,
      )
      .run({
        owner_scope: owner.id,
        key: row.key,
        content_type: row.contentType,
        size_bytes: row.size,
        content_hash: row.hash,
        run_id: input.runId,
        stage_id: input.stageId,
        attempt: input.attempt,
        now: input.now,
        relative_path: row.relative,
      });
    const storedNow = this.db
      .prepare(
        `SELECT owner_kind, owner_pipeline, owner_stage, owner_agent, hidden, status, deleted_at
         FROM artifacts WHERE owner_scope = ? AND key = ?`,
      )
      .get(owner.id, row.key) as
      | {
          owner_kind: string;
          owner_pipeline: string | null;
          owner_stage: string | null;
          owner_agent: string | null;
          hidden: number;
          status: string | null;
          deleted_at: string | null;
        }
      | undefined;
    if (storedNow === undefined) return;
    syncArtifactSearch(
      this.db,
      {
        key: row.key,
        title: row.title,
        description: null,
        tagsJson: "[]",
        summary: null,
        ownerText: artifactSearchOwnerText(storedNow),
        projectRootId: input.projectId,
        kind: row.kind,
        body: row.body,
        hidden: storedNow.hidden,
        status: storedNow.status,
        deleted: storedNow.deleted_at != null,
        ownerScope: owner.id,
      },
      { bodyIncomplete: row.bodyIncomplete },
    );
  }

  private liveRow(owner: OwnerScope, storageKey: string): LiveArtifactRow | undefined {
    return this.db
      .prepare(
        `SELECT a.kind, a.owner_kind, a.owner_pipeline, a.owner_stage, a.owner_agent,
                a.project_root_id, a.current_version, a.status, a.expired_reason,
                a.live_status, a.last_refreshed_at, a.last_error_code, a.deleted_at,
                v.manifest_json
         ${FROM}
         WHERE a.owner_scope = ? AND a.key = ?`,
      )
      .get(owner.id, storageKey) as LiveArtifactRow | undefined;
  }

  private snapshotRow(owner: OwnerScope, storageKey: string, bindingId: string, hash: string): ArtifactSnapshotRow | undefined {
    return this.db
      .prepare(
        `SELECT binding_id, args_hash, value_json, fetched_at, duration_ms, status, error_code
         FROM artifact_snapshots
         WHERE owner_scope = ? AND artifact_key = ? AND binding_id = ? AND args_hash = ?`,
      )
      .get(owner.id, storageKey, bindingId, hash) as ArtifactSnapshotRow | undefined;
  }

  private projectHolds(row: LiveArtifactRow | undefined, project: RefreshProject): row is LiveArtifactRow {
    return (
      row !== undefined &&
      !row.deleted_at &&
      storedProjectMatches(row.project_root_id, { id: project.projectId, path: project.projectRoot })
    );
  }

  async getLiveRow(owner: OwnerScope, storageKey: string): Promise<LiveArtifactRow | undefined> {
    return this.liveRow(owner, storageKey);
  }

  async getSnapshot(owner: OwnerScope, storageKey: string, bindingId: string, hash: string): Promise<ArtifactSnapshotRow | undefined> {
    return this.snapshotRow(owner, storageKey, bindingId, hash);
  }

  async markRefreshing(owner: OwnerScope, storageKey: string, now: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE artifacts SET live_status = 'refreshing', last_error_code = NULL, updated_at = ?
         WHERE owner_scope = ? AND key = ?`,
      )
      .run(now, owner.id, storageKey);
  }

  async storeRefresh(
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
  ): Promise<RefreshWriteOutcome> {
    return this.db
      .transaction((): RefreshWriteOutcome => {
        const current = this.liveRow(owner, storageKey);
        if (!this.projectHolds(current, input.project)) return { kind: "missing" };
        if (current.current_version !== input.startedVersion) return { kind: "superseded" };
        for (const item of input.results) {
          this.upsertSnapshot(owner, storageKey, item.bindingId, item.argsHash, item.valueJson, input.fetchedAt, item.durationMs);
        }
        const state = liveRefreshState(this.snapshotMeta(owner, storageKey), input.bindings, input.failed);
        this.db
          .prepare(
            `UPDATE artifacts
             SET live_status = @status, last_refreshed_at = @last_refreshed_at, last_error_code = @last_error_code
             WHERE owner_scope = @owner_scope AND key = @key AND current_version = @version AND deleted_at IS NULL`,
          )
          .run({
            owner_scope: owner.id,
            key: storageKey,
            version: input.startedVersion,
            status: state.status,
            last_refreshed_at: state.last_refreshed_at,
            last_error_code: input.lastErrorCode,
          });
        return { kind: "stored", status: state.status, last_refreshed_at: state.last_refreshed_at };
      })
      .immediate();
  }

  private upsertSnapshot(
    owner: OwnerScope,
    storageKey: string,
    bindingId: string,
    hash: string,
    valueJson: string,
    fetchedAt: string,
    durationMs: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO artifact_snapshots (
           owner_scope, artifact_key, binding_id, args_hash, value_json, fetched_at, duration_ms, status, error_code
         ) VALUES (
           @owner_scope, @artifact_key, @binding_id, @args_hash, @value_json, @fetched_at, @duration_ms, 'ok', NULL
         )
         ON CONFLICT(owner_scope, artifact_key, binding_id, args_hash) DO UPDATE SET
           value_json = excluded.value_json,
           fetched_at = excluded.fetched_at,
           duration_ms = excluded.duration_ms,
           status = 'ok',
           error_code = NULL`,
      )
      .run({
        owner_scope: owner.id,
        artifact_key: storageKey,
        binding_id: bindingId,
        args_hash: hash,
        value_json: valueJson,
        fetched_at: fetchedAt,
        duration_ms: Math.max(0, Math.round(durationMs)),
      });
  }

  async forceRefreshTerminal(owner: OwnerScope, storageKey: string): Promise<void> {
    const row = this.liveRow(owner, storageKey);
    if (!row || row.deleted_at || row.live_status !== "refreshing") return;
    const bindings = loadStoredLiveBindings(row.manifest_json)?.bindings ?? [];
    const state = liveRefreshState(this.snapshotMeta(owner, storageKey), bindings);
    const status = state.status === "fresh" ? "stale" : state.status;
    this.db
      .prepare(
        `UPDATE artifacts
         SET live_status = @status, last_error_code = COALESCE(last_error_code, 'artifact.refresh_failed')
         WHERE owner_scope = @owner_scope AND key = @key AND live_status = 'refreshing' AND deleted_at IS NULL`,
      )
      .run({ owner_scope: owner.id, key: storageKey, status });
  }

  async recoverRefreshing(
    owner: OwnerScope,
    input: { scope: "startup" } | { scope: "sweep"; staleBefore: string; heldKeys: readonly string[] },
  ): Promise<number> {
    const columns = this.db.prepare(`PRAGMA table_info(artifacts)`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "live_status")) return 0;
    if (!this.hasTable("artifact_snapshots")) return 0;
    const staleSql = `UPDATE artifacts
            SET live_status = CASE
                  WHEN EXISTS (
                    SELECT 1 FROM artifact_snapshots s
                     WHERE s.artifact_key = artifacts.key AND s.owner_scope = artifacts.owner_scope AND s.status = 'ok'
                  ) THEN 'stale'
                  ELSE 'error'
                END,
                last_error_code = 'artifact.refresh_failed'
          WHERE owner_scope = ? AND live_status = 'refreshing' AND deleted_at IS NULL`;
    if (input.scope === "startup") return this.db.prepare(staleSql).run(owner.id).changes;
    const sweepSql = `${staleSql} AND updated_at < ?${
      input.heldKeys.length > 0 ? ` AND key NOT IN (${input.heldKeys.map(() => "?").join(", ")})` : ""
    }`;
    return this.db.prepare(sweepSql).run(owner.id, input.staleBefore, ...input.heldKeys).changes;
  }

  async storeVariantSnapshot(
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
  ): Promise<"stored" | "missing" | "superseded"> {
    return this.db
      .transaction((): "stored" | "missing" | "superseded" => {
        const current = this.liveRow(owner, storageKey);
        if (!this.projectHolds(current, input.project)) return "missing";
        if (current.current_version !== input.startedVersion) return "superseded";
        if (!this.snapshotRow(owner, storageKey, input.bindingId, input.argsHash)) {
          const variants = this.db
            .prepare(
              `SELECT args_hash FROM artifact_snapshots
               WHERE owner_scope = ? AND artifact_key = ? AND binding_id = ? AND args_hash != ?
               ORDER BY fetched_at ASC, args_hash ASC`,
            )
            .all(owner.id, storageKey, input.bindingId, input.defaultArgsHash) as Array<{ args_hash: string }>;
          if (variants.length >= input.variantCap) {
            this.db
              .prepare(`DELETE FROM artifact_snapshots WHERE owner_scope = ? AND artifact_key = ? AND binding_id = ? AND args_hash = ?`)
              .run(owner.id, storageKey, input.bindingId, variants[0]!.args_hash);
          }
        }
        this.upsertSnapshot(owner, storageKey, input.bindingId, input.argsHash, input.valueJson, input.fetchedAt, input.durationMs);
        return "stored";
      })
      .immediate();
  }

  async findSavedArtifact(owner: OwnerScope, query: { artifactOwner: ArtifactOwner; id: string }): Promise<SavedArtifactRow | undefined> {
    const match = ownerMatchSql(query.artifactOwner);
    return this.db
      .prepare(
        `SELECT id, current_version, project_root_id, title, deleted_at, status FROM artifacts
         WHERE owner_scope = @owner_scope AND ${match.sql} AND id = @id
         ORDER BY deleted_at IS NULL DESC LIMIT 1`,
      )
      .get({ ...match.params, id: query.id, owner_scope: owner.id }) as SavedArtifactRow | undefined;
  }

  async getArtifactHead(owner: OwnerScope, storageKey: string): Promise<ArtifactHeadRow | undefined> {
    return this.db
      .prepare(`SELECT hidden, deleted_at, kind, current_version FROM artifacts WHERE owner_scope = ? AND key = ?`)
      .get(owner.id, storageKey) as ArtifactHeadRow | undefined;
  }

  async listOriginApprovals(owner: OwnerScope, storageKey: string): Promise<OriginApprovalRow[]> {
    return this.db
      .prepare(
        `SELECT artifact_key, origins_hash, origins_json, approved_at, approved_by
         FROM artifact_origin_approvals
         WHERE owner_scope = ? AND artifact_key = ?
         ORDER BY approved_at DESC, origins_hash DESC`,
      )
      .all(owner.id, storageKey) as OriginApprovalRow[];
  }

  async approveOrigins(
    owner: OwnerScope,
    input: { storageKey: string; hash: string; originsJson: string; approvedAt: string; by: OriginApprovalRow["approved_by"]; cap: number },
  ): Promise<void> {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            `INSERT INTO artifact_origin_approvals (owner_scope, artifact_key, origins_hash, origins_json, approved_at, approved_by)
             VALUES (@owner_scope, @key, @hash, @json, @at, @by)
             ON CONFLICT (owner_scope, artifact_key, origins_hash) DO UPDATE SET
               origins_json = excluded.origins_json,
               approved_at = excluded.approved_at,
               approved_by = excluded.approved_by`,
          )
          .run({ owner_scope: owner.id, key: input.storageKey, hash: input.hash, json: input.originsJson, at: input.approvedAt, by: input.by });
        this.db
          .prepare(
            `DELETE FROM artifact_origin_approvals
             WHERE owner_scope = @owner_scope AND artifact_key = @key
               AND origins_hash IN (
                 SELECT origins_hash FROM artifact_origin_approvals
                 WHERE owner_scope = @owner_scope AND artifact_key = @key
                 ORDER BY approved_at DESC, origins_hash DESC
                 LIMIT -1 OFFSET ${Math.max(0, Math.trunc(input.cap))}
               )`,
          )
          .run({ owner_scope: owner.id, key: input.storageKey });
      })
      .immediate();
  }

  async revokeOrigins(owner: OwnerScope, storageKey: string, hash?: string): Promise<number> {
    const result = this.db
      .transaction(() =>
        hash !== undefined
          ? this.db
              .prepare(`DELETE FROM artifact_origin_approvals WHERE owner_scope = ? AND artifact_key = ? AND origins_hash = ?`)
              .run(owner.id, storageKey, hash)
          : this.db.prepare(`DELETE FROM artifact_origin_approvals WHERE owner_scope = ? AND artifact_key = ?`).run(owner.id, storageKey),
      )
      .immediate();
    return result.changes;
  }

  async countSessionArtifacts(owner: OwnerScope, sessionId: string): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM artifacts
         WHERE owner_scope = ? AND scope = 'session' AND source_session_id = ?
           AND deleted_at IS NULL AND status = 'available'`,
      )
      .get(owner.id, sessionId) as { n: number };
    return Number(row.n);
  }

  async listSessionArtifacts(owner: OwnerScope, sessionId: string, id: string): Promise<SessionArtifactRow[]> {
    return this.db
      .prepare(
        `SELECT key, id, title, kind, current_version, status, expires_at,
                owner_kind, owner_agent, owner_pipeline, owner_stage, source_session_id
         FROM artifacts
         WHERE owner_scope = ? AND id = ? AND source_session_id = ? AND deleted_at IS NULL AND hidden = 0`,
      )
      .all(owner.id, id, sessionId) as SessionArtifactRow[];
  }

  async promoteSessionArtifact(owner: OwnerScope, storageKey: string, now: string): Promise<PromoteSessionOutcome> {
    const row = this.db
      .prepare(`SELECT scope, hidden, status, deleted_at FROM artifacts WHERE owner_scope = ? AND key = ?`)
      .get(owner.id, storageKey) as
      | { scope: string | null; hidden: number; status: string | null; deleted_at: string | null }
      | undefined;
    if (row === undefined || row.deleted_at !== null || row.hidden !== 0) return "not_found";
    if (row.scope !== "session") return "not_session";
    if (row.status === "expired") return "expired";
    this.db
      .prepare(`UPDATE artifacts SET scope = 'project', expires_at = NULL, updated_at = ? WHERE owner_scope = ? AND key = ?`)
      .run(now, owner.id, storageKey);
    return "promoted";
  }

  async expireDueSessionArtifacts(owner: OwnerScope, now: string): Promise<number> {
    const rows = this.db
      .prepare(
        `SELECT key FROM artifacts
         WHERE owner_scope = ? AND scope = 'session' AND status = 'available' AND deleted_at IS NULL
           AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(owner.id, now) as Array<{ key: string }>;
    if (rows.length === 0) return 0;
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE artifacts
           SET status = 'expired',
               expired_at = COALESCE(expired_at, @now),
               expired_reason = COALESCE(expired_reason, 'session_expired')
           WHERE owner_scope = @owner_scope AND scope = 'session' AND status = 'available' AND deleted_at IS NULL
             AND expires_at IS NOT NULL AND expires_at <= @now`,
        )
        .run({ now, owner_scope: owner.id });
      for (const row of rows) unindexArtifactSearch(this.db, row.key, owner.id);
    })();
    return rows.length;
  }

  async listSessionArtifactKeys(owner: OwnerScope, sessionIds: readonly string[]): Promise<string[]> {
    if (sessionIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT key FROM artifacts
         WHERE owner_scope = ? AND scope = 'session' AND source_session_id IN (${sessionIds.map(() => "?").join(", ")})`,
      )
      .all(owner.id, ...sessionIds) as Array<{ key: string }>;
    return rows.map((row) => row.key);
  }

  async deleteArtifactRows(owner: OwnerScope, storageKey: string, options?: { keepAttemptPublishes?: boolean }): Promise<void> {
    this.db.transaction(() => {
      // Nothing to delete for an owner that holds no row with this key.
      const owned = this.db.prepare(`SELECT 1 AS ok FROM artifacts WHERE owner_scope = ? AND key = ?`).get(owner.id, storageKey);
      if (owned === undefined) return;
      unindexArtifactSearch(this.db, storageKey, owner.id);
      const tables = options?.keepAttemptPublishes
        ? (["artifact_origin_approvals", "artifact_snapshots"] as const)
        : (["artifact_origin_approvals", "artifact_snapshots", "artifact_attempt_publishes"] as const);
      for (const table of tables) {
        this.db.prepare(`DELETE FROM ${table} WHERE owner_scope = ? AND artifact_key = ?`).run(owner.id, storageKey);
      }
      this.db.prepare(`DELETE FROM artifact_run_files WHERE owner_scope = ? AND artifact_key = ?`).run(owner.id, storageKey);
      this.db.prepare(`DELETE FROM artifact_versions WHERE owner_scope = ? AND key = ?`).run(owner.id, storageKey);
      this.db.prepare(`DELETE FROM artifacts WHERE owner_scope = ? AND key = ?`).run(owner.id, storageKey);
    })();
  }
}

/** The artifact store on a connection. It holds no state of its own beyond the connection. */
export function sqliteArtifactStore(db: Database.Database): SqliteArtifactStore {
  return new SqliteArtifactStore(db);
}

/** The stores a publish needs, over one connection. */
export function sqlitePublishStores(db: Database.Database): {
  artifacts: SqliteArtifactStore;
  agents: SqliteAgentStore;
  runs: { readRunIdentity(owner: OwnerScope, runId: string): Promise<RunIdentity | undefined> };
} {
  return {
    artifacts: sqliteArtifactStore(db),
    agents: new SqliteAgentStore(db),
    runs: { readRunIdentity: async (owner, runId) => readRunIdentityRow(db, owner, runId) },
  };
}
