import type Database from "better-sqlite3";
import { PATH_DENIED_MESSAGE, resolveContainedRelativePath } from "../../runread/readArtifact.js";
import { attemptArtifactsDir } from "../workspaceLayout.js";
import { artifactFtsSql } from "./artifactFtsSchema.js";
import {
  ARTIFACT_SEARCH_REPAIR_BATCH,
  ARTIFACT_SEARCH_START_BUDGET_MS,
  artifactSearchBodyKind,
  artifactSearchOwnerText,
  artifactSearchTagsText,
  extractSearchBody,
  readBoundedSearchFile,
} from "../../artifacts/search.js";
import { readStoredArtifactFile } from "../../artifacts/store.js";
import { ownerScope } from "../../owner/ownerScope.js";

/**
 * The artifact full-text index and its dirty queue. Only the SQLite artifact store and the Host's
 * start-up repair use this; everything else searches through `ArtifactStorePort`.
 */

const FILE_MESSAGES = {
  relativeRequired: "path must be relative to the run workspace",
  escapes: "path escapes the run workspace",
  notFound: (relativePath: string) => `Artifact not found: ${relativePath}`,
  denied: PATH_DENIED_MESSAGE,
};

let failWrites = false;
let failQuery = false;
let afterUnindex: (() => void) | undefined;
let loggedIndexFailure = false;
let loggedFtsFallback = false;
let loggedFtsRecreate = false;
let repairCursor = "";
let repairEpoch = 0;
let beforeRepairWrite: (() => Promise<void> | void) | undefined;
let ftsDdl: (db: Database.Database) => void = (db) => {
  db.exec(artifactFtsSql());
};

export function setArtifactSearchWriteFailureForTests(enabled: boolean): void {
  failWrites = enabled;
}

export function setArtifactSearchQueryFailureForTests(enabled: boolean): void {
  failQuery = enabled;
}

export function setArtifactSearchAfterUnindexForTests(fn?: () => void): void {
  afterUnindex = fn;
}

export function setArtifactSearchDdlForTests(fn?: (db: Database.Database) => void): void {
  ftsDdl = fn ?? ((db) => {
    db.exec(artifactFtsSql());
  });
}

export function setArtifactSearchBeforeRepairWriteForTests(fn?: () => Promise<void> | void): void {
  beforeRepairWrite = fn;
}

/** Stop the host-start repair loop. Further ticks are not scheduled. Idempotent. */
export function stopArtifactSearchRepair(): void {
  repairEpoch += 1;
}

export function resetArtifactSearchForTests(): void {
  failWrites = false;
  failQuery = false;
  afterUnindex = undefined;
  beforeRepairWrite = undefined;
  loggedIndexFailure = false;
  loggedFtsFallback = false;
  loggedFtsRecreate = false;
  repairCursor = "";
  setArtifactSearchDdlForTests(undefined);
}


type SearchRow = {
  key: string;
  title: string;
  description: string | null;
  tags_json: string;
  summary: string | null;
  owner_kind: string;
  owner_pipeline: string | null;
  owner_stage: string | null;
  owner_agent: string | null;
  project_root_id: string;
  kind: string;
  hidden: number;
  status: string | null;
  deleted_at: string | null;
  origin: string;
  current_version: number;
  updated_at: string;
  source_run_id: string | null;
  source_stage_id: string | null;
  source_attempt: number | null;
  relative_path: string | null;
  storage: string | null;
};

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { ok: number } | undefined;
  return row !== undefined;
}

function ftsMetaValue(db: Database.Database): string | undefined {
  if (!tableExists(db, "artifact_search_meta")) return undefined;
  const meta = db
    .prepare(`SELECT value FROM artifact_search_meta WHERE key = 'fts'`)
    .get() as { value: string } | undefined;
  return meta?.value;
}

function ensureSearchTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_search_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      owner_scope TEXT NOT NULL DEFAULT 'local'
    );
    CREATE TABLE IF NOT EXISTS artifact_search_dirty (
      owner_scope TEXT NOT NULL DEFAULT 'local',
      key TEXT NOT NULL,
      PRIMARY KEY (owner_scope, key)
    );
  `);
}

function setFtsMeta(db: Database.Database, value: "available" | "unavailable"): void {
  ensureSearchTables(db);
  db.prepare(
    `INSERT INTO artifact_search_meta (key, value) VALUES ('fts', @value)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run({ value });
}

export function artifactFtsReady(db: Database.Database): boolean {
  if (!tableExists(db, "artifact_fts")) {
    logFtsFallback();
    return false;
  }
  if (ftsMetaValue(db) === "unavailable") {
    logFtsFallback();
    return false;
  }
  return true;
}

/**
 * Recreate a missing or unavailable FTS table with the migration 027 DDL.
 * On success every artifact is marked dirty so the repair pass reindexes titles and bodies.
 * If creation fails, search stays on the text scan and this logs once per process.
 */
export function ensureArtifactSearchIndex(db: Database.Database): boolean {
  const missing = !tableExists(db, "artifact_fts");
  const unavailable = ftsMetaValue(db) === "unavailable";
  if (!missing && !unavailable) return true;
  try {
    ftsDdl(db);
    if (!tableExists(db, "artifact_fts")) {
      throw new Error("artifact_fts was not created");
    }
    setFtsMeta(db, "available");
    if (tableExists(db, "artifacts")) {
      db.exec(`INSERT OR IGNORE INTO artifact_search_dirty (owner_scope, key) SELECT owner_scope, key FROM artifacts`);
    }
    if (!loggedFtsRecreate) {
      loggedFtsRecreate = true;
      console.error("artifact search: full-text index recreated; queued artifacts for reindex");
    }
    return true;
  } catch (error) {
    try {
      setFtsMeta(db, "unavailable");
    } catch (metaError) {
      logIndexFailure(metaError);
    }
    logFtsFallback(error);
    return false;
  }
}

export function artifactSearchPendingCount(db: Database.Database): number {
  if (!tableExists(db, "artifact_search_dirty")) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM artifact_search_dirty`).get() as { n: number };
  return row.n;
}

export function artifactSearchQueryFailsForTests(): boolean {
  return failQuery;
}

function logFtsFallback(error?: unknown): void {
  if (loggedFtsFallback) return;
  loggedFtsFallback = true;
  const detail = error instanceof Error ? `: ${error.message}` : error !== undefined ? `: ${String(error)}` : "";
  console.error(`artifact search: full-text index unavailable, using a text scan${detail}`);
}

export function noteArtifactFtsQueryFailed(error: unknown): void {
  logFtsFallback(error);
}

function logIndexFailure(error: unknown): void {
  if (loggedIndexFailure) return;
  loggedIndexFailure = true;
  console.error(
    `artifact search: index update failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/** The owner scope rows belong to when a caller does not say. */
const LOCAL_SCOPE = "local";

function markDirty(db: Database.Database, key: string, ownerScope: string): void {
  if (!tableExists(db, "artifact_search_dirty")) return;
  db.prepare(
    `INSERT INTO artifact_search_dirty (owner_scope, key) VALUES (?, ?) ON CONFLICT(owner_scope, key) DO NOTHING`,
  ).run(ownerScope, key);
}

function clearDirty(db: Database.Database, key: string, ownerScope: string): void {
  if (!tableExists(db, "artifact_search_dirty")) return;
  db.prepare(`DELETE FROM artifact_search_dirty WHERE owner_scope = ? AND key = ?`).run(ownerScope, key);
}

function replaceFts(
  db: Database.Database,
  row: {
    key: string;
    title: string;
    description: string;
    tags: string;
    summary: string;
    owner: string;
    body: string;
    projectRootId: string;
    ownerScope: string;
  },
): void {
  if (!artifactFtsReady(db)) return;
  if (failWrites) throw new Error("injected search index failure");
  db.prepare(`DELETE FROM artifact_fts WHERE owner_scope = ? AND key = ?`).run(row.ownerScope, row.key);
  db.prepare(
    `INSERT INTO artifact_fts (
       title, description, tags, summary, owner, body, project_root_id, key, owner_scope
     ) VALUES (
       @title, @description, @tags, @summary, @owner, @body, @project_root_id, @key, @owner_scope
     )`,
  ).run({
    owner_scope: row.ownerScope,
    title: row.title,
    description: row.description,
    tags: row.tags,
    summary: row.summary,
    owner: row.owner,
    body: row.body,
    project_root_id: row.projectRootId,
    key: row.key,
  });
}

export function unindexArtifactSearch(db: Database.Database, key: string, ownerScope: string = LOCAL_SCOPE): void {
  try {
    if (!tableExists(db, "artifact_fts")) return;
    if (failWrites) throw new Error("injected search index failure");
    db.prepare(`DELETE FROM artifact_fts WHERE owner_scope = ? AND key = ?`).run(ownerScope, key);
  } catch (error) {
    logIndexFailure(error);
    markDirty(db, key, ownerScope);
    return;
  }
  clearDirty(db, key, ownerScope);
  afterUnindex?.();
}

export function syncArtifactSearch(
  db: Database.Database,
  row: {
    key: string;
    title: string;
    description: string | null;
    tagsJson: string | null;
    summary: string | null;
    ownerText: string;
    projectRootId: string;
    kind: string;
    body: string;
    hidden: number;
    status: string | null;
    deleted: boolean;
    /** Defaults to the local owner. */
    ownerScope?: string;
  },
  options?: { bodyIncomplete?: boolean },
): void {
  const ownerScope = row.ownerScope ?? LOCAL_SCOPE;
  try {
    if (row.hidden !== 0 || row.deleted) {
      unindexArtifactSearch(db, row.key, ownerScope);
      return;
    }
    replaceFts(db, {
      key: row.key,
      title: row.title,
      description: row.description ?? "",
      tags: artifactSearchTagsText(row.tagsJson),
      summary: row.summary ?? "",
      owner: row.ownerText,
      body: artifactSearchBodyKind(row.kind) ? row.body : "",
      projectRootId: row.projectRootId,
      ownerScope,
    });
    if (options?.bodyIncomplete) markDirty(db, row.key, ownerScope);
    else clearDirty(db, row.key, ownerScope);
  } catch (error) {
    logIndexFailure(error);
    markDirty(db, row.key, ownerScope);
  }
}

const SEARCH_ROW_SQL = `
  SELECT a.key, a.title, a.description, a.tags_json, a.summary,
         a.owner_kind, a.owner_pipeline, a.owner_stage, a.owner_agent, a.project_root_id,
         a.kind, a.hidden, a.status, a.deleted_at, a.origin, a.current_version, a.updated_at,
         a.source_run_id, a.source_stage_id, a.source_attempt,
         v.relative_path, v.storage
  FROM artifacts a
  LEFT JOIN artifact_versions v
    ON v.key = a.key AND v.version = a.current_version AND v.owner_scope = a.owner_scope
  WHERE a.owner_scope = ? AND a.key = ?
`;

function readSearchRow(db: Database.Database, key: string, ownerScope: string): SearchRow | undefined {
  return db.prepare(SEARCH_ROW_SQL).get(ownerScope, key) as SearchRow | undefined;
}

export function reindexArtifactSearchKey(
  db: Database.Database,
  key: string,
  body = "",
  ownerScope: string = LOCAL_SCOPE,
): void {
  const row = readSearchRow(db, key, ownerScope);
  if (row === undefined) {
    unindexArtifactSearch(db, key, ownerScope);
    return;
  }
  syncArtifactSearch(db, {
    key: row.key,
    title: row.title,
    description: row.description,
    tagsJson: row.tags_json,
    summary: row.summary,
    ownerText: artifactSearchOwnerText(row),
    projectRootId: row.project_root_id,
    kind: row.kind,
    body,
    hidden: row.hidden,
    status: row.status,
    deleted: row.deleted_at != null,
    ownerScope,
  });
}

export function hideArtifactFromSearch(db: Database.Database, key: string, ownerScope: string = LOCAL_SCOPE): void {
  db.transaction(() => {
    db.prepare(`UPDATE artifacts SET hidden = 1 WHERE owner_scope = ? AND key = ?`).run(ownerScope, key);
    unindexArtifactSearch(db, key, ownerScope);
  })();
}

export async function loadArtifactSearchBody(
  row: SearchRow,
  blobOwner: string,
  workspaceDirForRun?: (runId: string) => string,
): Promise<{ body: string; incomplete: boolean }> {
  if (!artifactSearchBodyKind(row.kind)) return { body: "", incomplete: false };
  try {
    if (row.storage === "store" && row.relative_path) {
      const bytes = await readStoredArtifactFile(ownerScope(blobOwner), row.key, row.current_version, row.relative_path);
      return { body: extractSearchBody(row.kind, bytes), incomplete: false };
    }
    if (
      row.origin === "indexed" &&
      workspaceDirForRun &&
      row.source_run_id &&
      row.source_stage_id &&
      row.source_attempt != null &&
      row.relative_path
    ) {
      const dir = attemptArtifactsDir(workspaceDirForRun(row.source_run_id), row.source_stage_id, row.source_attempt);
      const absolute = await resolveContainedRelativePath(dir, row.relative_path, FILE_MESSAGES);
      const bytes = await readBoundedSearchFile(absolute);
      return { body: extractSearchBody(row.kind, bytes), incomplete: false };
    }
  } catch (error) {
    logIndexFailure(error);
    return { body: "", incomplete: true };
  }
  return { body: "", incomplete: false };
}

type DirtyEntry = { ownerScope: string; key: string };

/** The repair cursor is the last (owner scope, key) examined, kept as JSON. */
function cursorEntry(): DirtyEntry {
  if (repairCursor === "") return { ownerScope: "", key: "" };
  try {
    const parsed = JSON.parse(repairCursor) as DirtyEntry;
    return { ownerScope: String(parsed.ownerScope ?? ""), key: String(parsed.key ?? "") };
  } catch {
    return { ownerScope: "", key: "" };
  }
}

/**
 * The next dirty entries after the cursor, wrapping to the start. `ownerScope` limits the batch to
 * one owner's queue; without it every owner's entries are taken in (owner, key) order.
 */
function nextDirtyKeys(db: Database.Database, limit: number, ownerScope?: string): DirtyEntry[] {
  const saved = cursorEntry();
  const cursor = ownerScope === undefined || saved.ownerScope === ownerScope ? saved : { ownerScope, key: "" };
  const only = ownerScope === undefined ? "" : "owner_scope = @owner AND";
  const toEntry = (row: { owner_scope: string; key: string }): DirtyEntry => ({ ownerScope: row.owner_scope, key: row.key });
  const params: Record<string, string> = { cursor_owner: cursor.ownerScope, cursor_key: cursor.key };
  if (ownerScope !== undefined) params.owner = ownerScope;
  const entries = (
    db
      .prepare(
        `SELECT owner_scope, key FROM artifact_search_dirty
         WHERE ${only} (owner_scope, key) > (@cursor_owner, @cursor_key)
         ORDER BY owner_scope ASC, key ASC LIMIT @limit`,
      )
      .all({ ...params, limit }) as Array<{ owner_scope: string; key: string }>
  ).map(toEntry);
  if (entries.length < limit) {
    const wrap = db
      .prepare(
        `SELECT owner_scope, key FROM artifact_search_dirty
         WHERE ${only} (owner_scope, key) <= (@cursor_owner, @cursor_key)
         ORDER BY owner_scope ASC, key ASC LIMIT @limit`,
      )
      .all({ ...params, limit: limit - entries.length }) as Array<{ owner_scope: string; key: string }>;
    for (const row of wrap) {
      if (!entries.some((entry) => entry.ownerScope === row.owner_scope && entry.key === row.key)) entries.push(toEntry(row));
    }
  }
  if (entries.length > 0) repairCursor = JSON.stringify(entries[entries.length - 1]);
  return entries;
}

function deferDirtyKey(db: Database.Database, key: string, ownerScope: string): void {
  db.prepare(`DELETE FROM artifact_search_dirty WHERE owner_scope = ? AND key = ?`).run(ownerScope, key);
  db.prepare(`INSERT INTO artifact_search_dirty (owner_scope, key) VALUES (?, ?)`).run(ownerScope, key);
}

export async function repairDirtyArtifactSearch(
  db: Database.Database,
  workspaceDirForRun?: (runId: string) => string,
  limit = ARTIFACT_SEARCH_REPAIR_BATCH,
  stopped?: () => boolean,
  /** Repair only this owner's queue. The Host's start-up repair passes none and takes every owner. */
  ownerScope?: string,
): Promise<number> {
  if (stopped?.()) return 0;
  if (limit <= 0 || !tableExists(db, "artifact_search_dirty")) return 0;
  const entries = nextDirtyKeys(db, limit, ownerScope);
  let repaired = 0;
  for (const { key, ownerScope } of entries) {
    if (stopped?.()) break;
    const row = readSearchRow(db, key, ownerScope);
    let body = "";
    let incomplete = false;
    if (row !== undefined && row.hidden === 0 && row.deleted_at == null) {
      const loaded = await loadArtifactSearchBody(row, ownerScope, workspaceDirForRun);
      body = loaded.body;
      incomplete = loaded.incomplete;
    }
    if (beforeRepairWrite) await beforeRepairWrite();
    if (stopped?.()) break;
    try {
      let skipped = false;
      db.transaction(() => {
        const fresh = db
          .prepare(`SELECT current_version, updated_at FROM artifacts WHERE owner_scope = ? AND key = ?`)
          .get(ownerScope, key) as { current_version: number; updated_at: string } | undefined;
        if (row === undefined) {
          if (fresh !== undefined) {
            markDirty(db, key, ownerScope);
            skipped = true;
            return;
          }
          unindexArtifactSearch(db, key, ownerScope);
          clearDirty(db, key, ownerScope);
          return;
        }
        if (
          fresh === undefined ||
          fresh.current_version !== row.current_version ||
          fresh.updated_at !== row.updated_at
        ) {
          markDirty(db, key, ownerScope);
          skipped = true;
          return;
        }
        syncArtifactSearch(
          db,
          {
            key: row.key,
            title: row.title,
            description: row.description,
            tagsJson: row.tags_json,
            summary: row.summary,
            ownerText: artifactSearchOwnerText(row),
            projectRootId: row.project_root_id,
            kind: row.kind,
            body,
            hidden: row.hidden,
            status: row.status,
            deleted: row.deleted_at != null,
            ownerScope,
          },
          { bodyIncomplete: incomplete },
        );
      })();
      repaired += 1;
      if (skipped) continue;
      const still = db
        .prepare(`SELECT 1 AS ok FROM artifact_search_dirty WHERE owner_scope = ? AND key = ?`)
        .get(ownerScope, key) as { ok: number } | undefined;
      if (still !== undefined && (incomplete || row === undefined)) {
        deferDirtyKey(db, key, ownerScope);
      }
    } catch (error) {
      if (stopped?.()) break;
      logIndexFailure(error);
      try {
        if (stopped?.()) break;
        markDirty(db, key, ownerScope);
        deferDirtyKey(db, key, ownerScope);
      } catch (markError) {
        if (stopped?.()) break;
        logIndexFailure(markError);
      }
    }
  }
  return repaired;
}

export async function repairArtifactSearchBudget(
  db: Database.Database,
  workspaceDirForRun?: (runId: string) => string,
  options?: {
    budgetMs?: number;
    now?: () => number;
    wait?: () => Promise<void>;
    batch?: number;
    stopped?: () => boolean;
  },
): Promise<{ pending: number; yielded: number; examined: number }> {
  const budgetMs = options?.budgetMs ?? ARTIFACT_SEARCH_START_BUDGET_MS;
  const now = options?.now ?? Date.now;
  const wait = options?.wait ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const batch = options?.batch ?? ARTIFACT_SEARCH_REPAIR_BATCH;
  const stopped = options?.stopped ?? (() => false);
  const pendingCount = (): number => {
    if (stopped()) return 0;
    return artifactSearchPendingCount(db);
  };
  const started = now();
  let yielded = 0;
  let examined = 0;
  try {
    while (pendingCount() > 0) {
      if (stopped() || now() - started >= budgetMs) break;
      const examinedBefore = examined;
      examined += await repairDirtyArtifactSearch(db, workspaceDirForRun, batch, stopped);
      if (stopped()) break;
      if (examined === examinedBefore) break;
      if (pendingCount() === 0) break;
      if (now() - started >= budgetMs) break;
      yielded += 1;
      await wait();
      if (stopped()) break;
    }
    return { pending: pendingCount(), yielded, examined };
  } catch (error) {
    if (stopped()) return { pending: 0, yielded, examined };
    throw error;
  }
}

export async function repairArtifactSearchOnHostStart(
  db: Database.Database,
  workspaceDirForRun?: (runId: string) => string,
  options?: {
    budgetMs?: number;
    now?: () => number;
    wait?: () => Promise<void>;
    scheduleTick?: (run: () => void) => void;
  },
): Promise<{ pending: number; yielded: number; examined: number }> {
  const epoch = repairEpoch;
  const stopped = () => repairEpoch !== epoch;
  try {
    if (stopped()) return { pending: 0, yielded: 0, examined: 0 };
    const before = artifactSearchPendingCount(db);
    const result = await repairArtifactSearchBudget(db, workspaceDirForRun, { ...options, stopped });
    if (!stopped() && result.pending > 0 && result.pending < before) {
      const schedule = options?.scheduleTick ?? ((run: () => void) => setImmediate(run));
      schedule(() => {
        if (stopped()) return;
        void repairArtifactSearchOnHostStart(db, workspaceDirForRun, options).catch((error) => {
          if (stopped()) return;
          logIndexFailure(error);
        });
      });
    }
    return result;
  } catch (error) {
    if (stopped()) return { pending: 0, yielded: 0, examined: 0 };
    throw error;
  }
}
