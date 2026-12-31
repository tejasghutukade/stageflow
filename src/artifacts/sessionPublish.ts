import { randomUUID } from "node:crypto";
import type { AgentStorePort } from "../agents/storePort.js";
import type { RunStore } from "../runstore/port.js";
import type { CatalogRoot } from "../config/resolveCatalogRoots.js";
import { ownerKeyFromRow } from "./owners.js";
import type { ArtifactOwner } from "./record.js";
import { ArtifactPublishError, type ArtifactIssue } from "./limits.js";
import { STATIC_CONTENT_MAX_BYTES } from "./limits.js";
import { publishArtifact, type PublishStores } from "./publish.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ArtifactStorePort } from "./storePort.js";
import { runFilePath } from "./runFiles.js";

/**
 * Shared in-session publish adapter. Stages and agents call this with an
 * owner and a source. Provenance is written in the same transaction as the
 * version, inside `publishArtifact`.
 *
 * Ticket 12 (agents) should call `publishSessionArtifact` with
 * `owner: { kind: "agent", agent }` and `source.sessionId`. Do not open
 * `state.db` from a stage worker; use `workerPublishArtifact` there.
 */
export type SessionPublishSource = {
  runId?: string;
  stageId?: string;
  attempt?: number;
  sessionId?: string | null;
};

export type SessionPublishContext = {
  ownerScope: OwnerScope;
  owner: ArtifactOwner;
  projectRoot?: string;
  source: SessionPublishSource;
};

export type SessionPublishBody = {
  id: string;
  kind: string;
  title: string;
  description?: string | null;
  tags?: string[];
  summary?: string | null;
  bytes: Buffer;
  manifest?: unknown;
  /** The `path` argument the bytes were read from. Recorded only when it names a file of the publishing attempt. */
  sourcePath?: string;
};

export type SessionPublishSuccess = {
  key: string;
  version: number;
  unchanged?: boolean;
  url?: string;
  project_root: string;
  warnings?: ArtifactIssue[];
};

export class SessionPublishError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly issues?: ArtifactIssue[],
  ) {
    super(message);
    this.name = "SessionPublishError";
  }
}

const WORKER_TIMEOUT_MS = 65_000;
/** Base64 of the content cap, plus a small allowance for the other IPC fields. */
export const WORKER_PUBLISH_BASE64_MAX_CHARS = Math.ceil(STATIC_CONTENT_MAX_BYTES / 3) * 4;
const WORKER_PUBLISH_IPC_OVERHEAD_CHARS = 64 * 1024;

/** The run reads artifact code needs. */
export type ArtifactRunLookup = Pick<RunStore, "readRunIdentity">;

/** What an in-session publish reads and writes. `agents` is absent when the Host has no agent store. */
export type SessionPublishStores = PublishStores & {
  agents?: Pick<AgentStorePort, "getDefinition" | "getSession">;
  runs: ArtifactRunLookup;
};

async function sessionPublishHidden(stores: SessionPublishStores, context: SessionPublishContext): Promise<boolean> {
  const runId = context.source.runId;
  if (runId !== undefined) {
    try {
      const run = await stores.runs.readRunIdentity(context.ownerScope, runId);
      if (run?.origin === "eval") return true;
    } catch {
      return true;
    }
  }
  const sessionId = context.source.sessionId;
  if (!sessionId) return false;
  // No agent store cannot say the session is not an eval session: hide, as a failed lookup does.
  return stores.agents === undefined ? true : agentSessionIsEval(stores.agents, context.ownerScope, sessionId);
}

/** True for an agent session an eval opened (its artifacts are hidden). Fails closed when the lookup fails. */
export async function agentSessionIsEval(
  agents: Pick<AgentStorePort, "getSession">,
  ownerScope: OwnerScope,
  sessionId: string,
): Promise<boolean> {
  try {
    const session = await agents.getSession(ownerScope, sessionId);
    return session?.source === "eval";
  } catch {
    return true;
  }
}

type WorkerTransport = {
  connected?: boolean;
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  off(event: "message" | "disconnect", listener: (message?: unknown) => void): unknown;
  once(event: "disconnect", listener: () => void): unknown;
};

export async function publishSessionArtifact(
  deps: {
    stores: SessionPublishStores;
    roots: readonly CatalogRoot[];
    catalog?: import("./bindings.js").BindingCatalog;
    programs?: import("./program.js").ProgramValidationGate;
  },
  context: SessionPublishContext,
  body: SessionPublishBody,
): Promise<SessionPublishSuccess> {
  const hidden = await sessionPublishHidden(deps.stores, context);
  const { runId, stageId, attempt } = context.source;
  const filePath =
    body.sourcePath !== undefined && runId !== undefined && stageId !== undefined && attempt !== undefined
      ? runFilePath(stageId, attempt, body.sourcePath)
      : undefined;
  return publishArtifact(deps.stores, {
    ownerScope: context.ownerScope,
    owner: context.owner,
    ...(context.projectRoot !== undefined ? { projectRoot: context.projectRoot } : {}),
    id: body.id,
    kind: body.kind,
    title: body.title,
    description: body.description,
    tags: body.tags,
    summary: body.summary,
    bytes: body.bytes,
    ...(body.manifest !== undefined ? { manifest: body.manifest } : {}),
    publishSource: "api",
    source: {
      kind: context.owner.kind,
      ...(context.source.runId !== undefined ? { runId: context.source.runId } : {}),
      ...(context.source.stageId !== undefined ? { stageId: context.source.stageId } : {}),
      ...(context.source.attempt !== undefined ? { attempt: context.source.attempt } : {}),
      ...(context.source.sessionId !== undefined ? { sessionId: context.source.sessionId } : {}),
      ...(filePath !== undefined ? { path: filePath } : {}),
    },
    ...(hidden ? { hidden: true, ownerNamespace: "eval" as const } : {}),
    roots: deps.roots,
    ...(deps.catalog ? { catalog: deps.catalog } : {}),
    ...(deps.programs ? { programs: deps.programs } : {}),
  }).then((result) => ({
    key: result.key,
    version: result.version,
    ...(result.unchanged ? { unchanged: true } : {}),
    url: result.url,
    project_root: result.project_root,
    ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }));
}

async function attemptIdForRun(
  stores: { artifacts: ArtifactStorePort; runs: ArtifactRunLookup },
  ownerScope: OwnerScope,
  source: { runId: string; stageId: string; attempt: number },
  stored: string,
): Promise<string | undefined> {
  const run = await stores.runs.readRunIdentity(ownerScope, source.runId);
  if (stored.includes("::")) {
    const id = stored.slice(stored.lastIndexOf("/") + 1);
    if (!run?.projectRoot || !run.pipelineId) return id;
    const visible = `${run.projectRoot}::stage:${run.pipelineId}:${source.stageId}/${id}`;
    const evalKey = `${run.projectRoot}::eval:stage:${run.pipelineId}:${source.stageId}/${id}`;
    return stored === visible || stored === evalKey ? id : undefined;
  }
  if (!run?.projectRoot || !run.pipelineId) return undefined;
  const visible = `${run.projectRoot}::stage:${run.pipelineId}:${source.stageId}/${stored}`;
  const evalKey = `${run.projectRoot}::eval:stage:${run.pipelineId}:${source.stageId}/${stored}`;
  return (await stores.artifacts.hasArtifactKey(ownerScope, [visible, evalKey])) ? stored : undefined;
}

export async function listPublishedIdsForAttempt(
  stores: { artifacts: ArtifactStorePort; runs: ArtifactRunLookup },
  ownerScope: OwnerScope,
  source: { runId: string; stageId: string; attempt: number },
): Promise<string[]> {
  const keys = await stores.artifacts.listAttemptPublishKeys(ownerScope, source);
  const ids: string[] = [];
  for (const key of keys) {
    const id = await attemptIdForRun(stores, ownerScope, source, key);
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

export type PublishedArtifactSummary = {
  key: string;
  version: number;
  kind: string;
  title: string;
};

function publishedKind(manifestJson: string | null, fallback: string): string {
  if (manifestJson === null) return fallback;
  try {
    const parsed = JSON.parse(manifestJson) as { kind?: unknown };
    if (typeof parsed.kind === "string" && parsed.kind.length > 0) return parsed.kind;
  } catch {
    return fallback;
  }
  return fallback;
}

export async function publishedArtifactsForRun(
  stores: { artifacts: ArtifactStorePort; runs: ArtifactRunLookup },
  ownerScope: OwnerScope,
  runId: string,
): Promise<Map<string, PublishedArtifactSummary[]>> {
  const run = await stores.runs.readRunIdentity(ownerScope, runId);
  const rows = await stores.artifacts.listPublishedForRun(ownerScope, {
    runId,
    run: run === undefined ? undefined : { projectRoot: run.projectRoot, pipelineId: run.pipelineId },
  });
  const grouped = new Map<string, PublishedArtifactSummary[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    const stored = row.storage_key.includes("::")
      ? row.storage_key.slice(row.storage_key.indexOf("::") + 2)
      : `${ownerKeyFromRow(row)}/${row.id}`;
    const item: PublishedArtifactSummary = {
      key: stored,
      version: row.version,
      kind: publishedKind(row.manifest_json, row.kind),
      title: row.title,
    };
    const dedupe = `${row.stage_id}\0${item.key}\0${item.version}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const list = grouped.get(row.stage_id);
    if (list) list.push(item);
    else grouped.set(row.stage_id, [item]);
  }
  return grouped;
}

export function assertWorkerPublishInput(input: unknown): void {
  if (input === null || typeof input !== "object") {
    throw new SessionPublishError("artifact.invalid_shape", "artifact publish input is missing", [
      { path: "input", message: "artifact publish input is missing" },
    ]);
  }
  const record = input as Record<string, unknown>;
  let extra = 0;
  for (const [key, value] of Object.entries(record)) {
    if (key === "content_base64") continue;
    if (typeof value === "string") extra += value.length;
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") extra += item.length;
    }
  }
  const encoded = record.content_base64;
  const encodedLength = typeof encoded === "string" ? encoded.length : 0;
  if (
    encodedLength > WORKER_PUBLISH_BASE64_MAX_CHARS ||
    encodedLength + extra > WORKER_PUBLISH_BASE64_MAX_CHARS + WORKER_PUBLISH_IPC_OVERHEAD_CHARS
  ) {
    throw new SessionPublishError(
      "artifact.too_large",
      `content is larger than ${STATIC_CONTENT_MAX_BYTES} bytes`,
      [{ path: "content", message: `content is larger than ${STATIC_CONTENT_MAX_BYTES} bytes` }],
    );
  }
}

export function artifactWorkerFault(error: unknown): {
  code: string;
  message: string;
  issues?: ArtifactIssue[];
} {
  if (error instanceof ArtifactPublishError || error instanceof SessionPublishError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.issues !== undefined ? { issues: error.issues } : {}),
    };
  }
  return { code: "artifact.invalid_shape", message: "artifact publish failed" };
}

export type ArtifactWorkerPublishInput = {
  id: string;
  kind: string;
  title: string;
  description?: string | null;
  tags?: string[];
  summary?: string | null;
  content_base64: string;
  manifest?: unknown;
  source_path?: string;
};

export function isArtifactWorkerMessage(
  message: unknown,
): message is { type: string; requestId?: unknown; input?: unknown } {
  if (message === null || typeof message !== "object") return false;
  const type = (message as { type?: unknown }).type;
  return type === "artifact.publish" || type === "artifact.expect";
}

function workerTransport(): WorkerTransport | undefined {
  const candidate = process as unknown as WorkerTransport;
  if (candidate.connected !== true || typeof candidate.send !== "function") return undefined;
  return candidate;
}

function workerCall<T>(
  type: "artifact.publish" | "artifact.expect",
  input: unknown,
  read: (response: {
    result?: SessionPublishSuccess;
    ids?: string[];
    error?: { code: string; message: string; issues?: ArtifactIssue[] };
  }) => T,
): Promise<T> {
  const transport = workerTransport();
  if (!transport) {
    return Promise.reject(new SessionPublishError("artifact.invalid_shape", "artifact publish is not available"));
  }
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const finish = (error?: SessionPublishError, value?: T): void => {
      clearTimeout(timer);
      transport.off("message", receive);
      transport.off("disconnect", disconnected);
      if (error) reject(error);
      else resolve(value as T);
    };
    const disconnected = (): void => {
      finish(new SessionPublishError("artifact.invalid_shape", "artifact publish is not available"));
    };
    const receive = (message: unknown): void => {
      const response = message as {
        type?: string;
        requestId?: string;
        result?: SessionPublishSuccess;
        ids?: string[];
        error?: { code: string; message: string; issues?: ArtifactIssue[] };
      };
      if (response?.type !== "artifact.response" || response.requestId !== requestId) return;
      if (response.error) {
        finish(new SessionPublishError(response.error.code, response.error.message, response.error.issues));
        return;
      }
      try {
        finish(undefined, read(response));
      } catch (error) {
        finish(error instanceof SessionPublishError ? error : new SessionPublishError("artifact.invalid_shape", "artifact publish failed"));
      }
    };
    const timer = setTimeout(disconnected, WORKER_TIMEOUT_MS);
    transport.on("message", receive);
    transport.once("disconnect", disconnected);
    transport.send({ type, requestId, ...(input !== undefined ? { input } : {}) }, (error) => {
      if (error) disconnected();
    });
  });
}

export function workerPublishArtifact(body: SessionPublishBody): Promise<SessionPublishSuccess> {
  const input: ArtifactWorkerPublishInput = {
    id: body.id,
    kind: body.kind,
    title: body.title,
    ...(body.description !== undefined ? { description: body.description } : {}),
    ...(body.tags !== undefined ? { tags: body.tags } : {}),
    ...(body.summary !== undefined ? { summary: body.summary } : {}),
    ...(body.manifest !== undefined ? { manifest: body.manifest } : {}),
    content_base64: body.bytes.toString("base64"),
    ...(body.sourcePath !== undefined ? { source_path: body.sourcePath } : {}),
  };
  return workerCall("artifact.publish", input, (response) => {
    if (!response.result || typeof response.result.key !== "string" || typeof response.result.version !== "number") {
      throw new SessionPublishError("artifact.invalid_shape", "artifact publish failed");
    }
    return response.result;
  });
}

export function workerPublishedIds(): Promise<string[]> {
  return workerCall("artifact.expect", undefined, (response) => {
    if (!Array.isArray(response.ids) || response.ids.some((id) => typeof id !== "string")) {
      throw new SessionPublishError("artifact.invalid_shape", "published artifacts cannot be verified");
    }
    return response.ids;
  });
}

export function decodeWorkerPublishBytes(contentBase64: unknown): Buffer {
  if (typeof contentBase64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) || contentBase64.length % 4 !== 0) {
    throw new SessionPublishError("artifact.invalid_shape", "content_base64 is not valid base64", [
      { path: "content_base64", message: "must be standard base64 with no whitespace" },
    ]);
  }
  if (contentBase64.length > WORKER_PUBLISH_BASE64_MAX_CHARS) {
    throw new SessionPublishError(
      "artifact.too_large",
      `content is larger than ${STATIC_CONTENT_MAX_BYTES} bytes`,
      [{ path: "content", message: `content is larger than ${STATIC_CONTENT_MAX_BYTES} bytes` }],
    );
  }
  const bytes = Buffer.from(contentBase64, "base64");
  if (bytes.length > STATIC_CONTENT_MAX_BYTES) {
    throw new SessionPublishError(
      "artifact.too_large",
      `content is larger than ${STATIC_CONTENT_MAX_BYTES} bytes`,
      [{ path: "content", message: `content is larger than ${STATIC_CONTENT_MAX_BYTES} bytes` }],
    );
  }
  return bytes;
}
