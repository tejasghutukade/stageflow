import { randomUUID } from "node:crypto";
import { scrubSecrets } from "../compaction/scrub.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { FunctionStorePort } from "./storePort.js";

export const FUNCTION_INVOCATION_KINDS = ["test", "verification", "route", "tool", "artifact"] as const;
export type FunctionInvocationKind = (typeof FUNCTION_INVOCATION_KINDS)[number];

export const FUNCTION_INVOCATION_STATUSES = ["succeeded", "failed", "uncertain"] as const;
export type FunctionInvocationStatus = (typeof FUNCTION_INVOCATION_STATUSES)[number];

const DIAGNOSTIC_CODES = new Set([
  "syntax",
  "invalid_input",
  "invalid_output",
  "invalid_export",
  "exception",
  "timeout",
  "cancelled",
  "resource_limit",
  "permission_denied",
  "missing_binding",
  "missing_fixture",
  "uncertain_outcome",
  "runtime_unavailable",
  "source_limit",
  "input_limit",
  "output_limit",
  "memory",
  "stack",
  "killed",
  "not_found",
  "file_limit",
  "job_limit",
  "duplicate",
]);

export type FunctionInvocationDraft = {
  projectKey: string;
  functionId: string;
  revision: number | null;
  sourceHash: string;
  kind: FunctionInvocationKind;
  status: FunctionInvocationStatus;
  durationMs: number;
  code?: string | null;
  detail?: string;
  body?: string;
  requestUrl?: string;
  attachmentId?: string | null;
  runId?: string | null;
  stageId?: string | null;
  attempt?: number | null;
  sessionId?: string | null;
};

export const FUNCTION_INVOCATION_LIST_DEFAULT = 200;
export const FUNCTION_INVOCATION_LIST_MAX = 1_000;
export const FUNCTION_HISTORY_DAYS_ENV = "STAGEFLOW_FUNCTION_HISTORY_DAYS";
export const FUNCTION_HISTORY_MAX_ROWS_ENV = "STAGEFLOW_FUNCTION_HISTORY_MAX_ROWS";
export const DEFAULT_FUNCTION_HISTORY_DAYS = 30;
export const DEFAULT_FUNCTION_HISTORY_MAX_ROWS = 50_000;
export const FUNCTION_HISTORY_PRUNE_BATCH = 5_000;
export const FUNCTION_HISTORY_DAYS_MAX = 3_650;
export const FUNCTION_HISTORY_MAX_ROWS_CAP = 1_000_000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type FunctionInvocationView = {
  id: string;
  functionId: string;
  revision: number | null;
  sourceHash: string;
  kind: FunctionInvocationKind;
  status: FunctionInvocationStatus;
  durationMs: number;
  code: string | null;
  attachmentId: string | null;
  runId: string | null;
  stageId: string | null;
  attempt: number | null;
  sessionId: string | null;
  createdAt: string;
};

export function diagnosticCode(code: string | null | undefined): string | null {
  if (typeof code !== "string" || code.length === 0) return null;
  if (scrubSecrets(code) !== code || !DIAGNOSTIC_CODES.has(code)) return "exception";
  return code;
}

/** The row to record for a finished invocation: a new id, the time now, a bounded duration and a known code. */
export function functionInvocationRow(draft: Omit<FunctionInvocationDraft, "projectKey">, now: Date = new Date()): FunctionInvocationView {
  return {
    id: randomUUID(),
    functionId: draft.functionId,
    revision: draft.revision,
    sourceHash: draft.sourceHash,
    kind: draft.kind,
    status: draft.status,
    durationMs: Math.max(0, Math.round(draft.durationMs)),
    code: diagnosticCode(draft.code),
    attachmentId: draft.attachmentId ?? null,
    runId: draft.runId ?? null,
    stageId: draft.stageId ?? null,
    attempt: draft.attempt ?? null,
    sessionId: draft.sessionId ?? null,
    createdAt: now.toISOString(),
  };
}

export async function recordFunctionInvocation(
  store: FunctionStorePort,
  owner: OwnerScope,
  draft: FunctionInvocationDraft,
): Promise<FunctionInvocationView> {
  const row = functionInvocationRow(draft);
  await store.recordInvocation(owner, draft.projectKey, row);
  return row;
}

export function functionHistoryLimits(env: NodeJS.ProcessEnv = process.env): { days: number; maxRows: number } {
  return {
    days: readPositiveInt(env, FUNCTION_HISTORY_DAYS_ENV, DEFAULT_FUNCTION_HISTORY_DAYS, FUNCTION_HISTORY_DAYS_MAX),
    maxRows: readPositiveInt(env, FUNCTION_HISTORY_MAX_ROWS_ENV, DEFAULT_FUNCTION_HISTORY_MAX_ROWS, FUNCTION_HISTORY_MAX_ROWS_CAP),
  };
}

function readPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const text = raw.trim();
  if (text.length > 10 || !/^\d+$/.test(text)) {
    throw new Error(`${key} must be an integer from 1 to ${max}`);
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer from 1 to ${max}`);
  }
  return value;
}

export function boundInvocationLimit(limit: number | undefined): number {
  if (limit === undefined) return FUNCTION_INVOCATION_LIST_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1) return FUNCTION_INVOCATION_LIST_DEFAULT;
  return Math.min(limit, FUNCTION_INVOCATION_LIST_MAX);
}

/** Prunes one batch of the owner's invocation history to the limits in `env`. Returns how many rows went. */
export function pruneFunctionInvocations(
  store: FunctionStorePort,
  owner: OwnerScope,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
  batch: number = FUNCTION_HISTORY_PRUNE_BATCH,
): Promise<number> {
  const { days, maxRows } = functionHistoryLimits(env);
  return store.pruneInvocations(owner, {
    cutoff: new Date(now.getTime() - days * DAY_MS).toISOString(),
    maxRows,
    limit: Math.max(1, Math.min(batch, FUNCTION_HISTORY_PRUNE_BATCH)),
  });
}
