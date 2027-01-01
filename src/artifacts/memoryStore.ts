import type { OwnerScope } from "../owner/ownerScope.js";
import { artifactOwnerKey, ownerSearchText, ownerSubstringMatches, type ArtifactOwner } from "./owners.js";
import type { ArtifactExpiredReason, ArtifactRow } from "./record.js";
import { loadStoredLiveBindings } from "./htmlManifest.js";
import type { LiveBinding } from "./manifest.js";
import { liveRefreshState, reconcileLiveSnapshots } from "./liveSnapshots.js";
import { storedProjectMatches } from "./projectIdentity.js";
import { artifactSearchTagsText } from "./search.js";
import { artifactSearchTerms, artifactSearchTextMatches } from "./searchTerms.js";
import type {
  ArtifactContentRow,
  ArtifactHeadRow,
  SavedArtifactRow,
  LiveArtifactRow,
  RefreshProject,
  RefreshWriteOutcome,
  IndexedWriteRow,
  PublishedRunRow,
  StageAttemptRef,
  ArtifactSearchFields,
  CommitVersionInput,
  PublishedHeadRow,
  PublishRowFields,
  AttemptPublishInput,
  VersionPruneRow,
  IndexedFileKindRow,
  IndexedFileRow,
  IndexedRepairRow,
  ArtifactListFilter,
  ArtifactOwnerFilter,
  ArtifactPageQuery,
  ArtifactSearchPage,
  ArtifactSearchQuery,
  ArtifactSnapshotRow,
  ArtifactStorePort,
  ArtifactVersionRow,
  RunFileRow,
  ArtifactVersionSummaryRow,
  OriginApprovalRow,
  PromoteSessionOutcome,
  SessionArtifactRow,
  StoredVersionRow,
} from "./storePort.js";

/** The artifact table row, before the current version's file fields are joined on. */
export type MemoryArtifactInput = Omit<ArtifactRow, "content_type" | "size_bytes" | "manifest_json">;

export type MemoryVersionInput = ArtifactVersionRow & { created_at: string; pinned?: boolean };

type RunFile = { runId: string; path: string; stageId: string; attempt: number; key: string; version: number };

type Entry = {
  artifact: MemoryArtifactInput;
  versions: MemoryVersionInput[];
  snapshots: ArtifactSnapshotRow[];
  approvals: Map<string, OriginApprovalRow>;
  /** The body text the last write gave for search. */
  body?: string;
};

export type MemoryArtifactStoreOptions = {
  /** Whether a session is an eval session. Artifacts created in one stay hidden. Default: none are. */
  isEvalSession?: (sessionId: string) => boolean;
};

/** Artifact rows in memory, for tests and for hosts that keep nothing on disk. Search matches whole words, as the SQLite full-text index does. */
export class MemoryArtifactStore implements ArtifactStorePort {
  private readonly owners = new Map<string, Map<string, Entry>>();
  private readonly attempts = new Map<string, Array<StageAttemptRef & { key: string; version: number }>>();
  private readonly runFiles = new Map<string, Map<string, RunFile>>();

  constructor(private readonly options: MemoryArtifactStoreOptions = {}) {}

  /** Test setup: adds or replaces one artifact with its versions. Writes are not on the port yet. */
  seedArtifact(
    owner: OwnerScope,
    artifact: MemoryArtifactInput,
    versions: readonly MemoryVersionInput[] = [],
    extra: { snapshots?: readonly ArtifactSnapshotRow[]; approvals?: Readonly<Record<string, string>> } = {},
  ): void {
    this.entries(owner).set(artifact.key, {
      artifact: { ...artifact },
      versions: versions.map((version) => ({ ...version })),
      snapshots: (extra.snapshots ?? []).map((snapshot) => ({ ...snapshot })),
      approvals: new Map(
        Object.entries(extra.approvals ?? {}).map(([hash, approvedAt]) => [
          hash,
          { artifact_key: artifact.key, origins_hash: hash, origins_json: "{}", approved_at: approvedAt, approved_by: "console" as const },
        ]),
      ),
    });
  }

  private recordRunFile(owner: OwnerScope, key: string, version: number, attempt: AttemptPublishInput): void {
    if (attempt.path === undefined) return;
    let files = this.runFiles.get(owner.id);
    if (files === undefined) this.runFiles.set(owner.id, (files = new Map()));
    const { runId, stageId, path } = attempt;
    files.set(`${runId}\0${path}`, { runId, path, stageId, attempt: attempt.attempt, key, version });
  }

  private recordAttempt(owner: OwnerScope, key: string, version: number, attempt: AttemptPublishInput | null): void {
    if (attempt === null) return;
    this.recordRunFile(owner, key, version, attempt);
    const list = this.attempts.get(owner.id) ?? [];
    const kept = list.filter(
      (row) => !(row.runId === attempt.runId && row.stageId === attempt.stageId && row.attempt === attempt.attempt && row.key === key),
    );
    kept.push({ runId: attempt.runId, stageId: attempt.stageId, attempt: attempt.attempt, key, version });
    this.attempts.set(owner.id, kept);
  }

  private entries(owner: OwnerScope): Map<string, Entry> {
    let entries = this.owners.get(owner.id);
    if (entries === undefined) {
      entries = new Map();
      this.owners.set(owner.id, entries);
    }
    return entries;
  }

  private all(owner: OwnerScope): Entry[] {
    return [...(this.owners.get(owner.id)?.values() ?? [])];
  }

  private joined(entry: Entry): ArtifactRow {
    const current = entry.versions.find((version) => version.version === entry.artifact.current_version);
    return {
      ...entry.artifact,
      content_type: current?.content_type ?? null,
      size_bytes: current?.size_bytes ?? null,
      manifest_json: current?.manifest_json ?? null,
    };
  }

  private isEval(row: MemoryArtifactInput): boolean {
    return row.source_session_id !== null && (this.options.isEvalSession?.(row.source_session_id) ?? false);
  }

  private matching(owner: OwnerScope, filter: ArtifactListFilter): Entry[] {
    return this.all(owner).filter(({ artifact }) => {
      if (artifact.deleted_at !== null || artifact.hidden !== 0 || this.isEval(artifact)) return false;
      if (filter.projectId !== undefined && artifact.project_root_id !== filter.projectId) return false;
      if (filter.status !== undefined && artifact.status !== filter.status) return false;
      if (filter.kind !== undefined && !kindMatches(artifact.kind, filter.kind)) return false;
      if (filter.live !== undefined && artifact.kind.toLowerCase().startsWith("live.") !== filter.live) return false;
      if (filter.tag !== undefined && !tagsOf(artifact.tags_json).includes(filter.tag)) return false;
      const scope = artifact.scope === "session" ? "session" : "project";
      if (scope !== (filter.scope ?? "project")) return false;
      return filter.owner === undefined || ownerMatches(artifact, filter.owner);
    });
  }

  async listPage(owner: OwnerScope, query: ArtifactPageQuery): Promise<ArtifactRow[]> {
    const rows = this.matching(owner, query).map((entry) => this.joined(entry));
    const primary = (row: ArtifactRow): string | number => {
      if (query.sort === "updated") return row.updated_at;
      if (query.sort === "title") return row.title.toLowerCase();
      return row.size_bytes ?? -1;
    };
    const sign = query.order === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const left = primary(a);
      const right = primary(b);
      if (left !== right) return (left < right ? -1 : 1) * sign;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    const cursor = query.cursor;
    const past =
      cursor === undefined
        ? rows
        : rows.filter((row) => {
            const value = primary(row);
            const bound = typeof value === "string" ? String(cursor.primary).toLowerCase() : Number(cursor.primary);
            if (value === bound) return row.key > cursor.key;
            return query.order === "desc" ? value < bound : value > bound;
          });
    return past.slice(0, query.limit);
  }

  async search(owner: OwnerScope, query: ArtifactSearchQuery): Promise<ArtifactSearchPage> {
    const terms = artifactSearchTerms(query.text);
    if (terms.length === 0) return { rows: [], total: 0 };
    const hits = this.matching(owner, query)
      .filter(({ artifact, body }) =>
        artifactSearchTextMatches(
          [
            artifact.title,
            artifact.description ?? "",
            artifactSearchTagsText(artifact.tags_json),
            artifact.summary ?? "",
            ownerSearchText(artifact),
            // The body of an expired row is not searched.
            artifact.status === "available" ? (body ?? "") : "",
          ],
          terms,
        ),
      )
      .map((entry) => this.joined(entry));
    hits.sort((a, b) => (a.updated_at === b.updated_at ? (a.key < b.key ? -1 : 1) : a.updated_at < b.updated_at ? 1 : -1));
    return { rows: hits.slice(query.offset, query.offset + query.limit), total: hits.length };
  }

  async findArtifacts(
    owner: OwnerScope,
    query: { artifactOwner: ArtifactOwner; id: string; projectId?: string },
  ): Promise<ArtifactRow[]> {
    const wanted = artifactOwnerKey(query.artifactOwner);
    return this.all(owner)
      .filter(({ artifact }) => {
        if (artifact.deleted_at !== null || artifact.hidden !== 0 || this.isEval(artifact)) return false;
        if (artifact.id !== query.id || artifactOwnerKey(ownerOf(artifact)) !== wanted) return false;
        return query.projectId === undefined || artifact.project_root_id === query.projectId;
      })
      .map((entry) => this.joined(entry))
      .sort((a, b) => (a.project_root_id < b.project_root_id ? -1 : a.project_root_id > b.project_root_id ? 1 : 0));
  }

  async locateContent(
    owner: OwnerScope,
    query: { artifactOwner: ArtifactOwner; id: string; projectId: string },
  ): Promise<ArtifactContentRow | undefined> {
    const [row] = (await this.findArtifacts(owner, query)).filter((item) => item.project_root_id === query.projectId);
    if (row === undefined) return undefined;
    const version = this.entries(owner).get(row.key)?.versions.find((item) => item.version === row.current_version);
    return {
      kind: row.kind,
      source_run_id: row.source_run_id,
      source_stage_id: row.source_stage_id,
      source_attempt: row.source_attempt,
      relative_path: version?.relative_path ?? null,
      content_hash: version?.content_hash ?? null,
      version_run_id: version?.source_run_id ?? null,
      version_stage_id: version?.source_stage_id ?? null,
      version_attempt: version?.source_attempt ?? null,
    };
  }

  async listVersions(owner: OwnerScope, storageKey: string): Promise<ArtifactVersionSummaryRow[]> {
    const versions = this.entries(owner).get(storageKey)?.versions ?? [];
    return [...versions]
      .sort((a, b) => b.version - a.version)
      .map((version) => ({
        version: version.version,
        size_bytes: version.size_bytes,
        content_hash: version.content_hash,
        created_at: version.created_at,
        pinned: version.pinned === true,
        manifest_json: version.manifest_json,
      }));
  }

  async getVersion(owner: OwnerScope, storageKey: string, version: number): Promise<ArtifactVersionRow | undefined> {
    const found = this.entries(owner).get(storageKey)?.versions.find((item) => item.version === version);
    if (found === undefined) return undefined;
    const { created_at: _createdAt, pinned: _pinned, ...row } = found;
    return row;
  }

  async listSnapshots(owner: OwnerScope, storageKey: string): Promise<ArtifactSnapshotRow[]> {
    return [...(this.entries(owner).get(storageKey)?.snapshots ?? [])]
      .sort((a, b) =>
        a.binding_id === b.binding_id ? compare(a.args_hash, b.args_hash) : compare(a.binding_id, b.binding_id),
      )
      .map((snapshot) => ({ ...snapshot }));
  }

  async getOriginApproval(owner: OwnerScope, storageKey: string, hash: string): Promise<{ approvedAt: string } | undefined> {
    const approval = this.entries(owner).get(storageKey)?.approvals.get(hash);
    return approval === undefined ? undefined : { approvedAt: approval.approved_at };
  }

  private currentPath(entry: Entry): string | null {
    return entry.versions.find((version) => version.version === entry.artifact.current_version)?.relative_path ?? null;
  }

  private indexedRow(entry: Entry): IndexedFileRow {
    return {
      key: entry.artifact.key,
      source_stage_id: entry.artifact.source_stage_id,
      source_attempt: entry.artifact.source_attempt,
      relative_path: this.currentPath(entry),
    };
  }

  async stampIndexedExpiry(owner: OwnerScope, runId: string, expiresAt: string): Promise<void> {
    for (const entry of this.all(owner)) {
      const { artifact } = entry;
      if (artifact.origin === "indexed" && artifact.source_run_id === runId && artifact.expires_at === null && artifact.deleted_at === null) {
        entry.artifact = { ...artifact, expires_at: expiresAt };
      }
    }
  }

  async expireIndexedRun(owner: OwnerScope, runId: string, reason: ArtifactExpiredReason, now: string): Promise<void> {
    if (reason === "run_deleted" || reason === "run_purged") this.dropRunFiles(owner, (file) => file.runId === runId);
    for (const entry of this.all(owner)) {
      const { artifact } = entry;
      if (artifact.origin === "indexed" && artifact.source_run_id === runId && artifact.status === "available" && artifact.deleted_at === null) {
        entry.artifact = { ...artifact, status: "expired", expired_at: artifact.expired_at ?? now, expired_reason: artifact.expired_reason ?? reason };
      }
    }
  }

  async listAvailableIndexed(owner: OwnerScope, runId: string): Promise<IndexedFileRow[]> {
    return this.all(owner)
      .filter(({ artifact }) => artifact.origin === "indexed" && artifact.source_run_id === runId && artifact.status === "available" && artifact.deleted_at === null)
      .map((entry) => this.indexedRow(entry));
  }

  async expireIndexedKeys(owner: OwnerScope, keys: readonly string[], reason: ArtifactExpiredReason, now: string): Promise<void> {
    for (const key of keys) {
      const entry = this.entries(owner).get(key);
      if (entry === undefined) continue;
      const { artifact } = entry;
      if (artifact.origin === "indexed" && artifact.status === "available" && artifact.deleted_at === null) {
        entry.artifact = { ...artifact, status: "expired", expired_at: artifact.expired_at ?? now, expired_reason: artifact.expired_reason ?? reason };
      }
    }
  }

  async listSlimmedIndexed(owner: OwnerScope, keys: readonly string[]): Promise<IndexedFileKindRow[]> {
    const rows: IndexedFileKindRow[] = [];
    for (const key of keys) {
      const entry = this.entries(owner).get(key);
      if (entry === undefined) continue;
      const { artifact } = entry;
      if (artifact.status === "expired" && artifact.expired_reason === "run_slimmed" && artifact.deleted_at === null) {
        rows.push({ ...this.indexedRow(entry), kind: artifact.kind });
      }
    }
    return rows;
  }

  async restoreSlimmedIndexed(owner: OwnerScope, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const entry = this.entries(owner).get(key);
      if (entry === undefined) continue;
      const { artifact } = entry;
      if (artifact.origin === "indexed" && artifact.status === "expired" && artifact.expired_reason === "run_slimmed" && artifact.deleted_at === null) {
        entry.artifact = { ...artifact, status: "available", expired_at: null, expired_reason: null };
      }
    }
  }

  async listIndexedRepairBatch(owner: OwnerScope, afterKey: string, limit: number): Promise<IndexedRepairRow[]> {
    const rows: IndexedRepairRow[] = [];
    for (const entry of [...this.all(owner)].sort((a, b) => compare(a.artifact.key, b.artifact.key))) {
      const { artifact } = entry;
      if (artifact.origin !== "indexed" || artifact.status !== "available" || artifact.deleted_at !== null || artifact.key <= afterKey) continue;
      rows.push({ ...this.indexedRow(entry), source_run_id: artifact.source_run_id ?? "" });
      if (rows.length >= limit) break;
    }
    return rows;
  }

  async getPublishedHead(owner: OwnerScope, storageKey: string): Promise<PublishedHeadRow | undefined> {
    const entry = this.entries(owner).get(storageKey);
    if (entry === undefined) return undefined;
    const current = entry.versions.find((version) => version.version === entry.artifact.current_version);
    return {
      origin: entry.artifact.origin,
      kind: entry.artifact.kind,
      current_version: entry.artifact.current_version,
      content_hash: current?.content_hash ?? null,
      storage: current?.storage ?? null,
    };
  }

  async maxVersion(owner: OwnerScope, storageKey: string): Promise<number> {
    return Math.max(0, ...(this.entries(owner).get(storageKey)?.versions.map((version) => version.version) ?? []));
  }

  async hasVersion(owner: OwnerScope, storageKey: string, version: number): Promise<boolean> {
    return this.entries(owner).get(storageKey)?.versions.some((item) => item.version === version) ?? false;
  }

  async republishUnchanged(
    owner: OwnerScope,
    input: { storageKey: string; row: PublishRowFields; attempt: AttemptPublishInput | null; version: number; search: ArtifactSearchFields },
  ): Promise<void> {
    const entry = this.entries(owner).get(input.storageKey);
    if (entry === undefined) return;
    this.recordAttempt(owner, input.storageKey, input.version, input.attempt);
    entry.artifact = {
      ...entry.artifact,
      title: input.row.title,
      description: input.row.description,
      tags_json: input.row.tagsJson,
      summary: input.row.summary,
      updated_at: input.row.now,
      status: "available",
      scope: input.row.scope,
      expires_at: input.row.expiresAt,
      expired_at: null,
      expired_reason: null,
      deleted_at: null,
    };
    entry.body = input.search.body;
  }

  async commitVersion(owner: OwnerScope, input: CommitVersionInput): Promise<void> {
    const entries = this.entries(owner);
    const existing = entries.get(input.storageKey);
    if (existing?.versions.some((item) => item.version === input.version)) {
      throw Object.assign(new Error("version already exists"), { code: "ARTIFACT_VERSION_CONFLICT" });
    }
    const { row, provenance } = input;
    const base = existing?.artifact;
    const artifact: MemoryArtifactInput = {
      live_status: null,
      last_refreshed_at: null,
      last_error_code: null,
      ...(base ?? {
        ...input.ownerColumns,
        key: input.storageKey,
        project_root_id: input.projectRootId,
        id: input.id,
        created_at: row.now,
        description: null,
        summary: null,
        origin: "published",
        source_run_id: null,
        source_stage_id: null,
        source_attempt: null,
        source_session_id: null,
        expired_at: null,
        expired_reason: null,
        deleted_at: null,
        tags_json: "[]",
        title: row.title,
        kind: input.kind,
        hidden: 0,
        status: "available",
        expires_at: null,
        updated_at: row.now,
        current_version: input.version,
      }),
      title: row.title,
      description: row.description,
      tags_json: row.tagsJson,
      summary: row.summary,
      kind: input.kind,
      origin: "published",
      current_version: input.version,
      source_run_id: provenance.sourceRunId,
      source_stage_id: provenance.sourceStageId,
      source_attempt: provenance.sourceAttempt,
      source_session_id: provenance.sourceSessionId,
      hidden: provenance.hidden,
      scope: row.scope,
      updated_at: row.now,
      status: "available",
      expires_at: row.expiresAt,
      expired_at: null,
      expired_reason: null,
      deleted_at: null,
    };
    const version: MemoryVersionInput = {
      version: input.version,
      storage: "store",
      relative_path: input.versionRow.relativePath,
      content_hash: input.versionRow.contentHash,
      content_type: input.versionRow.contentType,
      size_bytes: input.versionRow.sizeBytes,
      manifest_json: input.versionRow.manifestJson,
      source_run_id: provenance.sourceRunId,
      source_stage_id: provenance.sourceStageId,
      source_attempt: provenance.sourceAttempt,
      created_at: row.now,
      pinned: false,
    };
    if (input.failAfterInsert) throw new Error("injected publish version insert failure");
    this.recordAttempt(owner, input.storageKey, input.version, input.attempt);
    const versions = [...(existing?.versions ?? []), version];
    const previous = input.version > 1 ? versions.find((item) => item.version === input.version - 1) : undefined;
    const reconciled = reconcileLiveSnapshots({
      snapshots: existing?.snapshots ?? [],
      bindings: input.liveBindings,
      previousManifestJson: previous?.manifest_json ?? null,
    });
    entries.set(input.storageKey, {
      artifact: { ...artifact, ...reconciled.live },
      versions,
      snapshots: reconciled.keep,
      approvals: existing?.approvals ?? new Map(),
      body: input.search.body,
    });
  }

  async listVersionsForPrune(owner: OwnerScope, storageKey: string): Promise<VersionPruneRow[]> {
    return [...(this.entries(owner).get(storageKey)?.versions ?? [])]
      .sort((a, b) => b.version - a.version)
      .map((version) => ({
        version: version.version,
        pinned: version.pinned === true,
        storage: version.storage,
        ...([...(this.runFiles.get(owner.id)?.values() ?? [])].some((file) => file.key === storageKey && file.version === version.version)
          ? { runFile: true }
          : {}),
      }));
  }

  async deleteVersionRow(owner: OwnerScope, storageKey: string, version: number): Promise<void> {
    const entry = this.entries(owner).get(storageKey);
    if (entry !== undefined) entry.versions = entry.versions.filter((item) => item.version !== version);
    this.dropRunFiles(owner, (file) => file.key === storageKey && file.version === version);
  }

  async listRunFiles(owner: OwnerScope, runId: string): Promise<RunFileRow[]> {
    const rows: RunFileRow[] = [];
    for (const file of this.runFiles.get(owner.id)?.values() ?? []) {
      if (file.runId !== runId) continue;
      const entry = this.entries(owner).get(file.key);
      const version = entry?.versions.find((item) => item.version === file.version);
      if (entry === undefined || entry.artifact.deleted_at !== null || !version?.relative_path) continue;
      rows.push({
        path: file.path,
        stage_id: file.stageId,
        attempt: file.attempt,
        storage_key: file.key,
        version: file.version,
        relative_path: version.relative_path,
        content_hash: version.content_hash,
        size_bytes: version.size_bytes,
      });
    }
    return rows.sort((a, b) => compare(a.path, b.path));
  }

  private dropRunFiles(owner: OwnerScope, drop: (file: RunFile) => boolean): void {
    const files = this.runFiles.get(owner.id);
    if (files === undefined) return;
    for (const [id, file] of files) if (drop(file)) files.delete(id);
  }

  async listAttemptPublishKeys(owner: OwnerScope, attempt: StageAttemptRef): Promise<string[]> {
    return (this.attempts.get(owner.id) ?? [])
      .filter((row) => row.runId === attempt.runId && row.stageId === attempt.stageId && row.attempt === attempt.attempt)
      .map((row) => row.key)
      .sort(compare);
  }

  async hasArtifactKey(owner: OwnerScope, keys: readonly string[]): Promise<boolean> {
    const entries = this.entries(owner);
    return keys.some((key) => entries.has(key));
  }

  async listPublishedForRun(
    owner: OwnerScope,
    input: { runId: string; run: { projectRoot: string | null; pipelineId: string } | undefined },
  ): Promise<PublishedRunRow[]> {
    const rows = new Map<string, PublishedRunRow>();
    const add = (entry: Entry, version: MemoryVersionInput, stageId: string) => {
      const { artifact } = entry;
      const row: PublishedRunRow = {
        owner_kind: artifact.owner_kind,
        owner_pipeline: artifact.owner_pipeline,
        owner_stage: artifact.owner_stage,
        owner_agent: artifact.owner_agent,
        id: artifact.id,
        title: artifact.title,
        kind: artifact.kind,
        version: version.version,
        stage_id: stageId,
        manifest_json: version.manifest_json,
        storage_key: artifact.key,
      };
      rows.set(JSON.stringify(row), row);
    };
    for (const entry of this.all(owner)) {
      if (entry.artifact.deleted_at !== null || entry.artifact.hidden !== 0) continue;
      for (const version of entry.versions) {
        if (version.source_run_id === input.runId && version.source_stage_id !== null) add(entry, version, version.source_stage_id);
      }
    }
    for (const attempt of this.attempts.get(owner.id) ?? []) {
      if (attempt.runId !== input.runId) continue;
      for (const entry of this.all(owner)) {
        const { artifact } = entry;
        if (artifact.deleted_at !== null || artifact.owner_stage !== attempt.stageId) continue;
        const legacy =
          !attempt.key.includes("::") &&
          artifact.id === attempt.key &&
          input.run?.projectRoot != null &&
          artifact.project_root_id === input.run.projectRoot &&
          artifact.owner_pipeline === input.run.pipelineId;
        if (artifact.key !== attempt.key && !legacy) continue;
        const version = entry.versions.find((item) => item.version === attempt.version);
        if (version) add(entry, version, attempt.stageId);
      }
    }
    return [...rows.values()].sort((a, b) =>
      a.stage_id !== b.stage_id ? compare(a.stage_id, b.stage_id) : a.id !== b.id ? compare(a.id, b.id) : a.version - b.version,
    );
  }

  private dropIndexed(owner: OwnerScope, match: (artifact: MemoryArtifactInput) => boolean): void {
    const entries = this.entries(owner);
    for (const [key, entry] of entries) {
      if (entry.artifact.origin === "indexed" && match(entry.artifact)) entries.delete(key);
    }
  }

  async clearIndexedAttempt(owner: OwnerScope, attempt: StageAttemptRef): Promise<void> {
    this.dropIndexed(
      owner,
      (row) => row.source_run_id === attempt.runId && row.source_stage_id === attempt.stageId && row.source_attempt === attempt.attempt,
    );
  }

  async writeIndexedAttempt(
    owner: OwnerScope,
    input: StageAttemptRef & { rows: readonly IndexedWriteRow[]; pipelineId: string; projectId: string; now: string; expiresAt: string | null },
  ): Promise<void> {
    const entries = this.entries(owner);
    for (const row of input.rows) {
      const existing = entries.get(row.key)?.artifact;
      if (
        existing !== undefined &&
        (existing.origin !== "indexed" ||
          (existing.source_run_id === input.runId &&
            existing.source_stage_id === input.stageId &&
            existing.source_attempt !== null &&
            existing.source_attempt > input.attempt))
      ) {
        continue;
      }
      entries.set(row.key, {
        artifact: {
          key: row.key,
          owner_kind: "stage",
          owner_pipeline: input.pipelineId,
          owner_stage: input.stageId,
          owner_agent: null,
          project_root_id: input.projectId,
          id: row.id,
          title: row.title,
          description: null,
          tags_json: "[]",
          summary: null,
          kind: row.kind,
          origin: "indexed",
          current_version: 1,
          source_run_id: input.runId,
          source_stage_id: input.stageId,
          source_attempt: input.attempt,
          source_session_id: null,
          hidden: 0,
          scope: existing?.scope ?? "project",
          expires_at: existing?.expires_at ?? input.expiresAt,
          status: "available",
          expired_at: null,
          expired_reason: null,
          created_at: existing?.created_at ?? input.now,
          updated_at: input.now,
          deleted_at: null,
          live_status: existing?.live_status ?? null,
          last_refreshed_at: existing?.last_refreshed_at ?? null,
          last_error_code: existing?.last_error_code ?? null,
        },
        versions: [
          {
            version: 1,
            storage: null,
            relative_path: row.relative,
            content_hash: row.hash,
            content_type: row.contentType,
            size_bytes: row.size,
            manifest_json: null,
            source_run_id: input.runId,
            source_stage_id: input.stageId,
            source_attempt: input.attempt,
            created_at: input.now,
          },
        ],
        snapshots: entries.get(row.key)?.snapshots ?? [],
        approvals: entries.get(row.key)?.approvals ?? new Map(),
        body: row.body,
      });
    }
    const keep = new Set(input.rows.map((row) => row.id));
    this.dropIndexed(
      owner,
      (row) =>
        row.source_run_id === input.runId &&
        row.source_stage_id === input.stageId &&
        row.source_attempt !== null &&
        row.source_attempt <= input.attempt &&
        !keep.has(row.id),
    );
  }

  private liveRow(owner: OwnerScope, storageKey: string): LiveArtifactRow | undefined {
    const entry = this.entries(owner).get(storageKey);
    if (entry === undefined) return undefined;
    const { artifact } = entry;
    return {
      kind: artifact.kind,
      owner_kind: artifact.owner_kind,
      owner_pipeline: artifact.owner_pipeline,
      owner_stage: artifact.owner_stage,
      owner_agent: artifact.owner_agent,
      project_root_id: artifact.project_root_id,
      current_version: artifact.current_version,
      status: artifact.status,
      expired_reason: artifact.expired_reason,
      manifest_json: entry.versions.find((version) => version.version === artifact.current_version)?.manifest_json ?? null,
      live_status: artifact.live_status ?? null,
      last_refreshed_at: artifact.last_refreshed_at ?? null,
      last_error_code: artifact.last_error_code ?? null,
      deleted_at: artifact.deleted_at,
    };
  }

  private holds(owner: OwnerScope, storageKey: string, project: RefreshProject): Entry | undefined {
    const entry = this.entries(owner).get(storageKey);
    if (entry === undefined || entry.artifact.deleted_at !== null) return undefined;
    return storedProjectMatches(entry.artifact.project_root_id, { id: project.projectId, path: project.projectRoot }) ? entry : undefined;
  }

  private putSnapshot(entry: Entry, bindingId: string, hash: string, valueJson: string, fetchedAt: string, durationMs: number): void {
    entry.snapshots = entry.snapshots.filter((row) => !(row.binding_id === bindingId && row.args_hash === hash));
    entry.snapshots.push({
      binding_id: bindingId,
      args_hash: hash,
      value_json: valueJson,
      fetched_at: fetchedAt,
      duration_ms: Math.max(0, Math.round(durationMs)),
      status: "ok",
      error_code: null,
    });
  }

  async getLiveRow(owner: OwnerScope, storageKey: string): Promise<LiveArtifactRow | undefined> {
    return this.liveRow(owner, storageKey);
  }

  async getSnapshot(owner: OwnerScope, storageKey: string, bindingId: string, hash: string): Promise<ArtifactSnapshotRow | undefined> {
    const row = this.entries(owner).get(storageKey)?.snapshots.find((item) => item.binding_id === bindingId && item.args_hash === hash);
    return row === undefined ? undefined : { ...row };
  }

  async markRefreshing(owner: OwnerScope, storageKey: string, now: string): Promise<void> {
    const entry = this.entries(owner).get(storageKey);
    if (entry !== undefined) entry.artifact = { ...entry.artifact, live_status: "refreshing", last_error_code: null, updated_at: now };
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
    const entry = this.holds(owner, storageKey, input.project);
    if (entry === undefined) return { kind: "missing" };
    if (entry.artifact.current_version !== input.startedVersion) return { kind: "superseded" };
    for (const item of input.results) this.putSnapshot(entry, item.bindingId, item.argsHash, item.valueJson, input.fetchedAt, item.durationMs);
    const state = liveRefreshState(entry.snapshots, input.bindings, input.failed);
    entry.artifact = { ...entry.artifact, live_status: state.status, last_refreshed_at: state.last_refreshed_at, last_error_code: input.lastErrorCode };
    return { kind: "stored", status: state.status, last_refreshed_at: state.last_refreshed_at };
  }

  async forceRefreshTerminal(owner: OwnerScope, storageKey: string): Promise<void> {
    const entry = this.entries(owner).get(storageKey);
    if (entry === undefined || entry.artifact.deleted_at !== null || entry.artifact.live_status !== "refreshing") return;
    const manifest = this.liveRow(owner, storageKey)?.manifest_json ?? null;
    const state = liveRefreshState(entry.snapshots, loadStoredLiveBindings(manifest)?.bindings ?? []);
    entry.artifact = {
      ...entry.artifact,
      live_status: state.status === "fresh" ? "stale" : state.status,
      last_error_code: entry.artifact.last_error_code ?? "artifact.refresh_failed",
    };
  }

  async recoverRefreshing(
    owner: OwnerScope,
    input: { scope: "startup" } | { scope: "sweep"; staleBefore: string; heldKeys: readonly string[] },
  ): Promise<number> {
    let changed = 0;
    for (const entry of this.all(owner)) {
      const { artifact } = entry;
      if (artifact.live_status !== "refreshing" || artifact.deleted_at !== null) continue;
      if (input.scope === "sweep" && (artifact.updated_at >= input.staleBefore || input.heldKeys.includes(artifact.key))) continue;
      entry.artifact = {
        ...artifact,
        live_status: entry.snapshots.some((row) => row.status === "ok") ? "stale" : "error",
        last_error_code: "artifact.refresh_failed",
      };
      changed += 1;
    }
    return changed;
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
    const entry = this.holds(owner, storageKey, input.project);
    if (entry === undefined) return "missing";
    if (entry.artifact.current_version !== input.startedVersion) return "superseded";
    const exists = entry.snapshots.some((row) => row.binding_id === input.bindingId && row.args_hash === input.argsHash);
    if (!exists) {
      const variants = entry.snapshots
        .filter((row) => row.binding_id === input.bindingId && row.args_hash !== input.defaultArgsHash)
        .sort((a, b) => (a.fetched_at === b.fetched_at ? compare(a.args_hash, b.args_hash) : compare(a.fetched_at, b.fetched_at)));
      if (variants.length >= input.variantCap) {
        const victim = variants[0]!;
        entry.snapshots = entry.snapshots.filter((row) => !(row.binding_id === victim.binding_id && row.args_hash === victim.args_hash));
      }
    }
    this.putSnapshot(entry, input.bindingId, input.argsHash, input.valueJson, input.fetchedAt, input.durationMs);
    return "stored";
  }

  async findSavedArtifact(owner: OwnerScope, query: { artifactOwner: ArtifactOwner; id: string }): Promise<SavedArtifactRow | undefined> {
    const wanted = artifactOwnerKey(query.artifactOwner);
    const rows = this.all(owner)
      .map(({ artifact }) => artifact)
      .filter((row) => row.id === query.id && artifactOwnerKey(ownerOf(row)) === wanted)
      .sort((a, b) => Number(a.deleted_at !== null) - Number(b.deleted_at !== null));
    const row = rows[0];
    return row === undefined
      ? undefined
      : { id: row.id, current_version: row.current_version, project_root_id: row.project_root_id, title: row.title, deleted_at: row.deleted_at, status: row.status };
  }

  async countArtifacts(owner: OwnerScope): Promise<number> {
    return this.all(owner).filter(({ artifact }) => artifact.deleted_at === null).length;
  }

  async countIndexedArtifacts(owner: OwnerScope): Promise<number> {
    return this.all(owner).filter(
      ({ artifact }) => artifact.deleted_at === null && artifact.origin === "indexed",
    ).length;
  }

  async listStoredVersions(owner: OwnerScope): Promise<StoredVersionRow[]> {
    return this.all(owner).flatMap(({ artifact, versions }) =>
      versions
        .filter((version) => version.storage === "store")
        .map((version) => ({
          key: artifact.key,
          version: version.version,
          content_hash: version.content_hash,
          relative_path: version.relative_path,
          manifest_json: version.manifest_json,
        })),
    );
  }

  async reindexDirty(): Promise<number> {
    return 0;
  }

  async countPendingSearch(): Promise<number> {
    return 0;
  }

  async getArtifactHead(owner: OwnerScope, storageKey: string): Promise<ArtifactHeadRow | undefined> {
    const row = this.entries(owner).get(storageKey)?.artifact;
    if (row === undefined) return undefined;
    return { hidden: row.hidden, deleted_at: row.deleted_at, kind: row.kind, current_version: row.current_version };
  }

  async listOriginApprovals(owner: OwnerScope, storageKey: string): Promise<OriginApprovalRow[]> {
    return newestFirst([...(this.entries(owner).get(storageKey)?.approvals.values() ?? [])]);
  }

  async approveOrigins(
    owner: OwnerScope,
    input: { storageKey: string; hash: string; originsJson: string; approvedAt: string; by: OriginApprovalRow["approved_by"]; cap: number },
  ): Promise<void> {
    const entry = this.entries(owner).get(input.storageKey);
    if (entry === undefined) return;
    entry.approvals.set(input.hash, {
      artifact_key: input.storageKey,
      origins_hash: input.hash,
      origins_json: input.originsJson,
      approved_at: input.approvedAt,
      approved_by: input.by,
    });
    for (const row of newestFirst([...entry.approvals.values()]).slice(Math.max(0, Math.trunc(input.cap)))) {
      entry.approvals.delete(row.origins_hash);
    }
  }

  async revokeOrigins(owner: OwnerScope, storageKey: string, hash?: string): Promise<number> {
    const entry = this.entries(owner).get(storageKey);
    if (entry === undefined) return 0;
    if (hash !== undefined) return entry.approvals.delete(hash) ? 1 : 0;
    const count = entry.approvals.size;
    entry.approvals.clear();
    return count;
  }

  async countSessionArtifacts(owner: OwnerScope, sessionId: string): Promise<number> {
    return this.all(owner).filter(
      ({ artifact }) =>
        artifact.scope === "session" &&
        artifact.source_session_id === sessionId &&
        artifact.deleted_at === null &&
        artifact.status === "available",
    ).length;
  }

  async listSessionArtifacts(owner: OwnerScope, sessionId: string, id: string): Promise<SessionArtifactRow[]> {
    return this.all(owner)
      .filter(
        ({ artifact }) =>
          artifact.id === id && artifact.source_session_id === sessionId && artifact.deleted_at === null && artifact.hidden === 0,
      )
      .map(({ artifact }) => ({
        key: artifact.key,
        id: artifact.id,
        title: artifact.title,
        kind: artifact.kind,
        current_version: artifact.current_version,
        status: artifact.status,
        expires_at: artifact.expires_at,
        owner_kind: artifact.owner_kind,
        owner_agent: artifact.owner_agent,
        owner_pipeline: artifact.owner_pipeline,
        owner_stage: artifact.owner_stage,
        source_session_id: artifact.source_session_id,
      }));
  }

  async promoteSessionArtifact(owner: OwnerScope, storageKey: string, now: string): Promise<PromoteSessionOutcome> {
    const entry = this.entries(owner).get(storageKey);
    if (entry === undefined || entry.artifact.deleted_at !== null || entry.artifact.hidden !== 0) return "not_found";
    if (entry.artifact.scope !== "session") return "not_session";
    if (entry.artifact.status === "expired") return "expired";
    entry.artifact = { ...entry.artifact, scope: "project", expires_at: null, updated_at: now };
    return "promoted";
  }

  async expireDueSessionArtifacts(owner: OwnerScope, now: string): Promise<number> {
    let expired = 0;
    for (const entry of this.all(owner)) {
      const { artifact } = entry;
      if (
        artifact.scope !== "session" ||
        artifact.status !== "available" ||
        artifact.deleted_at !== null ||
        artifact.expires_at === null ||
        artifact.expires_at > now
      ) {
        continue;
      }
      entry.artifact = {
        ...artifact,
        status: "expired",
        expired_at: artifact.expired_at ?? now,
        expired_reason: artifact.expired_reason ?? "session_expired",
      };
      expired += 1;
    }
    return expired;
  }

  async listSessionArtifactKeys(owner: OwnerScope, sessionIds: readonly string[]): Promise<string[]> {
    const wanted = new Set(sessionIds);
    return this.all(owner)
      .filter(({ artifact }) => artifact.scope === "session" && artifact.source_session_id !== null && wanted.has(artifact.source_session_id))
      .map(({ artifact }) => artifact.key);
  }

  async deleteArtifactRows(owner: OwnerScope, storageKey: string, _options?: { keepAttemptPublishes?: boolean }): Promise<void> {
    this.owners.get(owner.id)?.delete(storageKey);
    this.dropRunFiles(owner, (file) => file.key === storageKey);
  }
}

function newestFirst(rows: OriginApprovalRow[]): OriginApprovalRow[] {
  return rows.sort((a, b) =>
    a.approved_at === b.approved_at ? compare(b.origins_hash, a.origins_hash) : compare(b.approved_at, a.approved_at),
  );
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ownerOf(row: MemoryArtifactInput): ArtifactOwner {
  if (row.owner_kind === "agent") return { kind: "agent", agent: row.owner_agent ?? "" };
  if (row.owner_kind === "guide") return { kind: "guide" };
  return { kind: "stage", pipeline: row.owner_pipeline ?? "", stage: row.owner_stage ?? "" };
}

function ownerMatches(row: MemoryArtifactInput, filter: ArtifactOwnerFilter): boolean {
  if (filter.mode === "owner") return artifactOwnerKey(ownerOf(row)) === artifactOwnerKey(filter.owner);
  return ownerSubstringMatches(row, filter.value);
}

function kindMatches(kind: string, filter: string): boolean {
  const have = kind.toLowerCase();
  const want = filter.toLowerCase();
  return filter.includes(".") ? have === want : have.startsWith(`${want}.`);
}

function tagsOf(tagsJson: string): string[] {
  try {
    const parsed = JSON.parse(tagsJson) as unknown;
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}
