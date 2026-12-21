import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { globalStageflowHome } from "../project/globalHome.js";
import { requestOwnerOr } from "../owner/context.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import type { SummaryLine } from "./definitionSummary.js";
import type { AgentAuthorDraft } from "../operatorAgent/index.js";

export type AuthorSessionMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  summaryLines?: SummaryLine[];
};

export type AuthorSessionRecord = {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  draft: AgentAuthorDraft;
  transcript: AuthorSessionMessage[];
  model?: string;
};

function guardSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || trimmed === ".") {
    throw new Error("agent.invalid");
  }
  return trimmed;
}

export function authorSessionsDir(storeRoot = globalStageflowHome()): string {
  return path.join(storeRoot, "agents", "author-sessions");
}

export function authorSessionFilePath(sessionId: string, storeRoot = globalStageflowHome()): string {
  return path.join(authorSessionsDir(storeRoot), guardSessionId(sessionId), "session.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseMessage(value: unknown): AuthorSessionMessage | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (value.role !== "user" && value.role !== "assistant") return null;
  if (typeof value.text !== "string") return null;
  if (typeof value.createdAt !== "string" || !value.createdAt) return null;
  const summaryLines = Array.isArray(value.summaryLines)
    ? value.summaryLines.flatMap((line) => {
        if (!isPlainObject(line) || typeof line.label !== "string" || typeof line.value !== "string") return [];
        return [{ label: line.label, value: line.value }];
      })
    : [];
  return {
    id: value.id,
    role: value.role,
    text: value.text,
    createdAt: value.createdAt,
    ...(summaryLines.length > 0 ? { summaryLines } : {}),
  };
}

export function parseAuthorSession(value: unknown): AuthorSessionRecord | null {
  if (!isPlainObject(value) || value.version !== 1) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return null;
  if (!isPlainObject(value.draft)) return null;
  if (!Array.isArray(value.transcript)) return null;
  const transcript: AuthorSessionMessage[] = [];
  for (const entry of value.transcript) {
    const message = parseMessage(entry);
    if (!message) return null;
    transcript.push(message);
  }
  const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : undefined;
  return {
    version: 1,
    id: value.id,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    draft: value.draft,
    transcript,
    ...(model ? { model } : {}),
  };
}

function writeRecord(record: AuthorSessionRecord, storeRoot?: string): void {
  const file = authorSessionFilePath(record.id, storeRoot);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(record));
}

export function createAuthorSession(input: { draft?: AgentAuthorDraft; model?: string } = {}, storeRoot?: string): AuthorSessionRecord {
  const now = new Date().toISOString();
  const record: AuthorSessionRecord = {
    version: 1,
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
    draft: { ...(input.draft ?? {}) },
    transcript: [],
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
  };
  writeRecord(record, storeRoot);
  return record;
}

export function readAuthorSession(sessionId: string, storeRoot?: string): AuthorSessionRecord | null {
  let file: string;
  try {
    file = authorSessionFilePath(sessionId, storeRoot);
  } catch {
    return null;
  }
  if (!existsSync(file)) return null;
  try {
    return parseAuthorSession(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    return null;
  }
}

export function saveAuthorSession(record: AuthorSessionRecord, storeRoot?: string): AuthorSessionRecord {
  const next = { ...record, updatedAt: new Date().toISOString() };
  writeRecord(next, storeRoot);
  return next;
}

/** Removes the session directory. Returns false when the id is invalid or missing. */
export function deleteAuthorSession(sessionId: string, storeRoot?: string): boolean {
  let file: string;
  try {
    file = authorSessionFilePath(sessionId, storeRoot);
  } catch {
    return false;
  }
  const dir = path.dirname(file);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

export type AuthorDraftSummary = {
  id: string;
  name: string;
  updatedAt: string;
  messages: number;
};

function draftTitle(draft: AgentAuthorDraft): string {
  const name = typeof draft.name === "string" ? draft.name.trim() : "";
  return name || "Untitled draft";
}

export function draftHasWork(record: AuthorSessionRecord): boolean {
  if (record.transcript.length > 0) return true;
  for (const key of ["name", "instructions", "description"] as const) {
    const value = record.draft[key];
    if (typeof value === "string" && value.trim()) return true;
  }
  return false;
}

/** Unsaved author sessions, newest first. Empty shells with no name and no chat are left out. */
export function listAuthorDrafts(storeRoot = globalStageflowHome()): AuthorDraftSummary[] {
  const dir = authorSessionsDir(storeRoot);
  if (!existsSync(dir)) return [];
  const drafts: AuthorDraftSummary[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const record = readAuthorSession(entry.name, storeRoot);
    if (!record || !draftHasWork(record)) continue;
    drafts.push({
      id: record.id,
      name: draftTitle(record.draft),
      updatedAt: record.updatedAt,
      messages: record.transcript.length,
    });
  }
  drafts.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return drafts;
}

/**
 * Where an Agent Author session and its draft are kept, per owner. A Host whose disk does not outlive it passes its
 * own (`createHost({ stores: { authorSessions } })`); `defineAuthorSessionStoreConformance` checks one.
 */
export interface AuthorSessionStorePort {
  /** `owner`'s session, or undefined when `owner` has none with this id. */
  get(owner: OwnerScope, sessionId: string): Promise<AuthorSessionRecord | undefined>;
  /** Saves `record` as `owner`'s, replacing the session with the same id. */
  put(owner: OwnerScope, record: AuthorSessionRecord): Promise<void>;
  /** Removes `owner`'s session; false when it had none. */
  delete(owner: OwnerScope, sessionId: string): Promise<boolean>;
  /** Every session of `owner`. */
  list(owner: OwnerScope): Promise<AuthorSessionRecord[]>;
}

/** The owner Agent Author work runs for when none is given: the request's, else the local owner (the CLI). */
export function currentAuthorOwner(): OwnerScope {
  return requestOwnerOr(LOCAL_OWNER);
}

/** The data directory an owner's author sessions are kept under: `$STAGEFLOW_HOME`, or `owners/<digest>/` for another owner. */
function ownerStoreRoot(home: string, owner: OwnerScope): string {
  return sameOwner(owner, LOCAL_OWNER) ? home : path.join(home, "owners", ownerSecretsDirName(owner));
}

/**
 * Author sessions as files: the local owner's under `$STAGEFLOW_HOME/agents/author-sessions/<id>/session.json`, as
 * before, any other owner's under `$STAGEFLOW_HOME/owners/<digest>/agents/author-sessions/`.
 */
export function createFileAuthorSessionStore(home?: string): AuthorSessionStorePort {
  const root = (owner: OwnerScope) => ownerStoreRoot(home ?? globalStageflowHome(), owner);
  return {
    async get(owner, sessionId) {
      return readAuthorSession(sessionId, root(owner)) ?? undefined;
    },
    async put(owner, record) {
      writeRecord(record, root(owner));
    },
    async delete(owner, sessionId) {
      return deleteAuthorSession(sessionId, root(owner));
    },
    async list(owner) {
      const dir = authorSessionsDir(root(owner));
      if (!existsSync(dir)) return [];
      const records: AuthorSessionRecord[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const record = readAuthorSession(entry.name, root(owner));
        if (record) records.push(record);
      }
      return records;
    },
  };
}

/** Author sessions in memory, per owner: for tests and for a Host that keeps them elsewhere. */
export class MemoryAuthorSessionStore implements AuthorSessionStorePort {
  private readonly rows = new Map<string, Map<string, AuthorSessionRecord>>();

  private of(owner: OwnerScope): Map<string, AuthorSessionRecord> {
    let rows = this.rows.get(owner.id);
    if (!rows) this.rows.set(owner.id, (rows = new Map()));
    return rows;
  }

  async get(owner: OwnerScope, sessionId: string): Promise<AuthorSessionRecord | undefined> {
    const found = this.of(owner).get(sessionId);
    return found ? structuredClone(found) : undefined;
  }

  async put(owner: OwnerScope, record: AuthorSessionRecord): Promise<void> {
    this.of(owner).set(record.id, structuredClone(record));
  }

  async delete(owner: OwnerScope, sessionId: string): Promise<boolean> {
    return this.of(owner).delete(sessionId);
  }

  async list(owner: OwnerScope): Promise<AuthorSessionRecord[]> {
    return [...this.of(owner).values()].map((record) => structuredClone(record));
  }
}

/** A new, empty session of `owner`, saved to `store`. */
export async function startAuthorSession(
  store: AuthorSessionStorePort,
  owner: OwnerScope,
  input: { draft?: AgentAuthorDraft; model?: string } = {},
): Promise<AuthorSessionRecord> {
  const now = new Date().toISOString();
  const record: AuthorSessionRecord = {
    version: 1,
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
    draft: { ...(input.draft ?? {}) },
    transcript: [],
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
  };
  await store.put(owner, record);
  return record;
}

/** Saves `record` as `owner`'s with a fresh `updatedAt`. */
export async function storeAuthorSession(store: AuthorSessionStorePort, owner: OwnerScope, record: AuthorSessionRecord): Promise<AuthorSessionRecord> {
  const next = { ...record, updatedAt: new Date().toISOString() };
  await store.put(owner, next);
  return next;
}

/** `owner`'s unsaved author sessions, newest first. Empty shells with no name and no chat are left out. */
export async function listOwnerAuthorDrafts(store: AuthorSessionStorePort, owner: OwnerScope): Promise<AuthorDraftSummary[]> {
  const drafts = (await store.list(owner))
    .filter(draftHasWork)
    .map((record) => ({ id: record.id, name: draftTitle(record.draft), updatedAt: record.updatedAt, messages: record.transcript.length }));
  drafts.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return drafts;
}
