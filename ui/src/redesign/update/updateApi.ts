import { authorizationHeaders, notifyControlTokenRequired } from "../../api/controlToken";
import type { UpdateApplyState, UpdatePreflightResult, UpdateStatus } from "./updateTypes";

export class UpdateApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly body: Record<string, unknown> | null;

  constructor(code: string, status: number, message: string, body: Record<string, unknown> | null = null) {
    super(message);
    this.name = "UpdateApiError";
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

const ROOT = "/api/update";

async function readError(response: Response): Promise<UpdateApiError> {
  let body: { code?: unknown; error?: unknown; blockers?: unknown; warnings?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // not JSON
  }
  const code = typeof body.code === "string" ? body.code : "update_failed";
  const message =
    typeof body.error === "string" ? body.error : `Request failed (${response.status})`;
  return new UpdateApiError(code, response.status, message, body as Record<string, unknown>);
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(path, {
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...authorizationHeaders(),
      ...init.headers,
    },
  });
}

export async function getUpdateStatus(): Promise<UpdateStatus> {
  const response = await call(ROOT);
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as UpdateStatus;
}

export type CheckUpdateResult =
  | { rateLimited: false; status: UpdateStatus }
  | { rateLimited: true; code: string; status: UpdateStatus };

export async function checkUpdateNow(): Promise<CheckUpdateResult> {
  const response = await call(`${ROOT}/check`, { method: "POST" });
  if (response.status === 401) notifyControlTokenRequired();
  if (response.status === 429) {
    const body = (await response.json()) as { code?: string; status?: UpdateStatus };
    const status = body.status;
    if (!status) throw await readError(response);
    return {
      rateLimited: true,
      code: typeof body.code === "string" ? body.code : "update_check_rate_limited",
      status,
    };
  }
  if (!response.ok) throw await readError(response);
  return { rateLimited: false, status: (await response.json()) as UpdateStatus };
}

export async function skipUpdateVersion(): Promise<UpdateStatus> {
  const response = await call(`${ROOT}/skip`, { method: "POST" });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as UpdateStatus;
}

export async function unskipUpdateVersion(): Promise<UpdateStatus> {
  const response = await call(`${ROOT}/skip`, { method: "DELETE" });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as UpdateStatus;
}

export async function putUpdateChecksEnabled(checksEnabled: boolean): Promise<UpdateStatus> {
  const response = await call(`${ROOT}/settings`, {
    method: "PUT",
    body: JSON.stringify({ checksEnabled }),
  });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as UpdateStatus;
}

export async function fetchUpdatePreflight(version: string): Promise<UpdatePreflightResult> {
  const response = await call(`${ROOT}/preflight?version=${encodeURIComponent(version)}`);
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as UpdatePreflightResult;
}

export type UpdateApplyResponse = { apply: UpdateApplyState };

export async function applyUpdate(version: string): Promise<UpdateApplyResponse> {
  const response = await call(`${ROOT}/apply`, {
    method: "POST",
    body: JSON.stringify({ version, confirm: version }),
  });
  if (response.status === 401) notifyControlTokenRequired();
  if (response.status === 202) {
    return (await response.json()) as UpdateApplyResponse;
  }
  throw await readError(response);
}

export async function cancelUpdateApply(): Promise<UpdateStatus> {
  const response = await call(`${ROOT}/cancel`, { method: "POST", body: "{}" });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  await response.json();
  return getUpdateStatus();
}

export type LivezBody = {
  ok: boolean;
  version: string;
};

export async function fetchLivez(): Promise<LivezBody | null> {
  try {
    const response = await fetch("/livez");
    if (!response.ok) return null;
    return (await response.json()) as LivezBody;
  } catch {
    return null;
  }
}

export type BackupCreateResult = {
  path: string;
  bytes: number;
};

export async function createHostBackup(): Promise<BackupCreateResult> {
  const response = await call("/api/backup", { method: "POST", body: "{}" });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as BackupCreateResult;
}