import type { OwnerScope } from "../owner/ownerScope.js";
import { artifactOwnerKey, ownerSearchText, type ArtifactOwner } from "./owners.js";
import type { ArtifactRow } from "./record.js";
import { artifactSearchTerms } from "./search.js";
import type {
  ArtifactContentRow,
  ArtifactListFilter,
  ArtifactOwnerFilter,
  ArtifactPageQuery,
  ArtifactSearchPage,
  ArtifactSearchQuery,
  ArtifactSnapshotRow,
  ArtifactStorePort,
  ArtifactVersionRow,
  ArtifactVersionSummaryRow,
  PromoteSessionOutcome,
  SessionArtifactRow,
} from "./storePort.js";

/** The artifact table row, before the current version's file fields are joined on. */
export type MemoryArtifactInput = Omit<ArtifactRow, "content_type" | "size_bytes" | "manifest_json">;

export type MemoryVersionInput = ArtifactVersionRow & { created_at: string; pinned?: boolean };

type Entry = {
  artifact: MemoryArtifactInput;
  versions: MemoryVersionInput[];
  snapshots: ArtifactSnapshotRow[];
  approvals: Map<string, string>;
};

export type MemoryArtifactStoreOptions = {
  /** Whether a session is an eval session. Artifacts created in one stay hidden. Default: none are. */
  isEvalSession?: (sessionId: string) => boolean;
};

/** Artifact rows in memory, for tests and for hosts that keep nothing on disk. Search is a substring match. */
export class MemoryArtifactStore implements ArtifactStorePort {
  private readonly owners = new Map<string, Map<string, Entry>>();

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
      approvals: new Map(Object.entries(extra.approvals ?? {})),
    });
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
    const terms = artifactSearchTerms(query.text).map((term) => term.toLowerCase());
    if (terms.length === 0) return { rows: [], total: 0 };
    const hits = this.matching(owner, query)
      .filter(({ artifact }) => {
        const haystack = [
          artifact.title,
          artifact.description ?? "",
          artifact.tags_json,
          artifact.summary ?? "",
          artifact.id,
          ownerSearchText(artifact),
        ]
          .join(" ")
          .toLowerCase();
        return terms.every((term) => haystack.includes(term));
      })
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
    const approvedAt = this.entries(owner).get(storageKey)?.approvals.get(hash);
    return approvedAt === undefined ? undefined : { approvedAt };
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

  async deleteArtifactRows(owner: OwnerScope, storageKey: string): Promise<void> {
    this.owners.get(owner.id)?.delete(storageKey);
  }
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
  return ownerSearchText(row).toLowerCase().includes(filter.value.toLowerCase());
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
