import { randomUUID } from "node:crypto";
import path from "node:path";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  parseWorkshopSessionMutationSnapshot,
  type WorkshopSessionMutationSnapshot,
} from "./sessionMutations.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { openDrafts, type Drafts, type DraftsSource } from "../drafts/drafts.js";

export const WORKSHOP_SESSION_TITLE_MAX_LENGTH = 80;

export type WorkshopSessionMessageRole = "assistant" | "user" | "system";

export type WorkshopSessionAttachment = {
  name: string;
  size: number;
  mediaType: string;
};

export type WorkshopSessionMessage = {
  id: string;
  role: WorkshopSessionMessageRole;
  text: string;
  createdAt: string;
  attachments?: WorkshopSessionAttachment[];
  mutations?: WorkshopSessionMutationSnapshot[];
};

export type WorkshopSessionRecord = {
  version: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  transcript: WorkshopSessionMessage[];
  piSessionId: string | null;
  activeBuildId?: string;
};

export type WorkshopSessionSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  activeBuildId?: string;
};

export type WorkshopSessionAppendMessage = {
  id?: string;
  role: WorkshopSessionMessageRole;
  text: string;
  createdAt?: string;
  attachments?: WorkshopSessionAttachment[];
  mutations?: WorkshopSessionMutationSnapshot[];
};

export type WorkshopSessionStoreErrorCode = "workshop_session_not_found";

export class WorkshopSessionStoreError extends Error {
  declare readonly _tag: "WorkshopSessionStoreError";
  readonly code: WorkshopSessionStoreErrorCode;
  readonly sessionId?: string;

  constructor(
    message: string,
    code: WorkshopSessionStoreErrorCode,
    sessionId?: string,
  ) {
    super(message);
    this.name = "WorkshopSessionStoreError";
    this.code = code;
    if (sessionId !== undefined) this.sessionId = sessionId;
  }
}

defineErrorTag(WorkshopSessionStoreError, "WorkshopSessionStoreError");

export function resolveWorkshopSessionStoreRoot(): string {
  return globalStageflowHome();
}

export function workshopSessionsDir(storeRoot: string): string {
  return path.join(storeRoot, "workshop", "sessions");
}

export function workshopSessionDir(
  storeRoot: string,
  sessionId: string,
): string {
  return path.join(workshopSessionsDir(storeRoot), guardSessionId(sessionId));
}

export function workshopSessionFilePath(
  storeRoot: string,
  sessionId: string,
): string {
  return path.join(workshopSessionDir(storeRoot, sessionId), "session.json");
}

export function workshopSessionPiFilePath(
  storeRoot: string,
  sessionId: string,
): string {
  return path.join(workshopSessionDir(storeRoot, sessionId), "pi-session.jsonl");
}

export class InvalidWorkshopSessionIdError extends Error {}

function guardSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed === "."
  ) {
    throw new InvalidWorkshopSessionIdError(`invalid workshop session id: ${sessionId}`);
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function truncateWorkshopSessionTitle(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  if (collapsed.length <= WORKSHOP_SESSION_TITLE_MAX_LENGTH) return collapsed;
  return collapsed.slice(0, WORKSHOP_SESSION_TITLE_MAX_LENGTH).trimEnd();
}

function parseMessage(value: unknown): WorkshopSessionMessage | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (
    value.role !== "assistant" &&
    value.role !== "user" &&
    value.role !== "system"
  ) {
    return null;
  }
  if (typeof value.text !== "string") return null;
  if (typeof value.createdAt !== "string" || !value.createdAt) return null;
  const attachments = Array.isArray(value.attachments)
    ? value.attachments.flatMap((entry) => {
        const parsed = parseAttachment(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  let mutations: WorkshopSessionMutationSnapshot[] | undefined;
  if (value.mutations !== undefined) {
    if (!Array.isArray(value.mutations)) return null;
    const parsedMutations: WorkshopSessionMutationSnapshot[] = [];
    for (const entry of value.mutations) {
      const parsed = parseWorkshopSessionMutationSnapshot(entry);
      if (!parsed) return null;
      parsedMutations.push(parsed);
    }
    if (parsedMutations.length > 0) mutations = parsedMutations;
  }
  return {
    id: value.id,
    role: value.role,
    text: value.text,
    createdAt: value.createdAt,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(mutations ? { mutations } : {}),
  };
}

function parseAttachment(value: unknown): WorkshopSessionAttachment | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.name !== "string" || !value.name) return null;
  if (typeof value.size !== "number" || !Number.isFinite(value.size)) return null;
  if (typeof value.mediaType !== "string") return null;
  return { name: value.name, size: value.size, mediaType: value.mediaType };
}

export function parseWorkshopSessionRecord(
  value: unknown,
): WorkshopSessionRecord | null {
  if (!isPlainObject(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.title !== "string") return null;
  if (typeof value.createdAt !== "string" || !value.createdAt) return null;
  if (typeof value.updatedAt !== "string" || !value.updatedAt) return null;
  if (!Array.isArray(value.transcript)) return null;
  if (value.piSessionId !== null && typeof value.piSessionId !== "string") {
    return null;
  }
  if (
    value.activeBuildId !== undefined &&
    value.activeBuildId !== null &&
    typeof value.activeBuildId !== "string"
  ) {
    return null;
  }

  const transcript: WorkshopSessionMessage[] = [];
  for (const entry of value.transcript) {
    const msg = parseMessage(entry);
    if (!msg) return null;
    transcript.push(msg);
  }

  const activeBuildId =
    typeof value.activeBuildId === "string" ? value.activeBuildId.trim() : "";

  return {
    version: 1,
    id: value.id,
    title: value.title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    transcript,
    piSessionId: value.piSessionId,
    ...(activeBuildId ? { activeBuildId } : {}),
  };
}

function writeSession(drafts: Drafts, record: WorkshopSessionRecord): Promise<void> {
  return drafts.store.put(drafts.owner, "workshop_session", record.id, {
    version: 1,
    id: record.id,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    transcript: record.transcript,
    piSessionId: record.piSessionId,
    ...(record.activeBuildId ? { activeBuildId: record.activeBuildId } : {}),
  });
}

export async function readWorkshopSession(
  source: DraftsSource,
  sessionId: string,
): Promise<WorkshopSessionRecord | null> {
  let id: string;
  try {
    id = guardSessionId(sessionId);
  } catch {
    return null;
  }
  const drafts = openDrafts(source);
  const parsed = parseWorkshopSessionRecord(await drafts.store.get(drafts.owner, "workshop_session", id));
  return parsed && parsed.id === id ? parsed : null;
}

/** Reads, changes and saves one session with no other change to it in between. */
function changeSession(
  source: DraftsSource,
  sessionId: string,
  change: (record: WorkshopSessionRecord) => WorkshopSessionRecord,
): Promise<WorkshopSessionRecord> {
  const drafts = openDrafts(source);
  return drafts.exclusive(`workshop_session\n${drafts.owner.id}\n${sessionId}`, async () => {
    const next = change(await getWorkshopSession(drafts, sessionId));
    await writeSession(drafts, next);
    return next;
  });
}

export async function createWorkshopSession(
  source: DraftsSource,
  options?: {
    id?: string;
    now?: Date;
    piSessionId?: string | null;
  },
): Promise<WorkshopSessionRecord> {
  const id = options?.id?.trim() || randomUUID();
  guardSessionId(id);
  const drafts = openDrafts(source);
  return drafts.exclusive(`workshop_session\n${drafts.owner.id}\n${id}`, async () => {
    if (await readWorkshopSession(drafts, id)) {
      throw new Error(`workshop session already exists: ${id}`);
    }
    const now = (options?.now ?? new Date()).toISOString();
    const record: WorkshopSessionRecord = {
      version: 1,
      id,
      title: "",
      createdAt: now,
      updatedAt: now,
      transcript: [],
      piSessionId: options?.piSessionId ?? null,
    };
    await writeSession(drafts, record);
    return record;
  });
}

export async function getWorkshopSession(
  source: DraftsSource,
  sessionId: string,
): Promise<WorkshopSessionRecord> {
  const record = await readWorkshopSession(source, sessionId);
  if (!record) {
    throw new WorkshopSessionStoreError(
      `workshop_session_not_found: ${sessionId}`,
      "workshop_session_not_found",
      sessionId,
    );
  }
  return record;
}

export async function listWorkshopSessions(
  source: DraftsSource,
): Promise<WorkshopSessionSummary[]> {
  const drafts = openDrafts(source);
  const summaries: WorkshopSessionSummary[] = [];
  for (const row of await drafts.store.list(drafts.owner, "workshop_session")) {
    const record = parseWorkshopSessionRecord(row);
    if (!record) continue;
    summaries.push({
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.activeBuildId ? { activeBuildId: record.activeBuildId } : {}),
    });
  }
  summaries.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) {
      return a.updatedAt < b.updatedAt ? 1 : -1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return summaries;
}

export async function appendWorkshopSessionMessages(
  source: DraftsSource,
  sessionId: string,
  messages: readonly WorkshopSessionAppendMessage[],
  options?: { now?: Date },
): Promise<WorkshopSessionRecord> {
  return changeSession(source, sessionId, (record) => {
  const now = (options?.now ?? new Date()).toISOString();
  let title = record.title;
  const appended: WorkshopSessionMessage[] = [];
  for (const msg of messages) {
    const entry: WorkshopSessionMessage = {
      id: msg.id?.trim() || randomUUID(),
      role: msg.role,
      text: msg.text,
      createdAt: msg.createdAt || now,
      ...(msg.attachments && msg.attachments.length > 0
        ? {
            attachments: msg.attachments.map(({ name, size, mediaType }) => ({
              name,
              size,
              mediaType,
            })),
          }
        : {}),
      ...(msg.mutations && msg.mutations.length > 0
        ? {
            mutations: msg.mutations.map((mutation) => ({
              ...mutation,
              affectedStageIds: [...mutation.affectedStageIds],
              artifacts: mutation.artifacts.map((artifact) => ({ ...artifact })),
            })),
          }
        : {}),
    };
    appended.push(entry);
    if (!title && entry.role === "user" && entry.text.trim()) {
      title = truncateWorkshopSessionTitle(entry.text);
    }
  }
  const next: WorkshopSessionRecord = {
    ...record,
    title,
    updatedAt: now,
    transcript: [...record.transcript, ...appended],
  };
  return next;
  });
}

export async function updateWorkshopSessionPiSessionId(
  source: DraftsSource,
  sessionId: string,
  piSessionId: string | null,
  options?: { now?: Date },
): Promise<WorkshopSessionRecord> {
  return changeSession(source, sessionId, (record) => ({
    ...record,
    piSessionId,
    updatedAt: (options?.now ?? new Date()).toISOString(),
  }));
}

export async function updateWorkshopSessionActiveBuildId(
  source: DraftsSource,
  sessionId: string,
  activeBuildId: string | null,
  options?: { now?: Date },
): Promise<WorkshopSessionRecord> {
  return changeSession(source, sessionId, (record) => {
    const trimmed = activeBuildId?.trim() ?? "";
    const next: WorkshopSessionRecord = {
      ...record,
      updatedAt: (options?.now ?? new Date()).toISOString(),
    };
    if (trimmed) {
      next.activeBuildId = trimmed;
    } else {
      delete next.activeBuildId;
    }
    return next;
  });
}
