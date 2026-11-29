import { authorizationHeaders, notifyControlTokenRequired } from "../../api/controlToken";
import type { UpdateStatus } from "./updateTypes";

export class UpdateApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "UpdateApiError";
    this.code = code;
    this.status = status;
  }
}

const ROOT = "/api/update";

async function readError(response: Response): Promise<UpdateApiError> {
  let body: { code?: unknown; error?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // not JSON
  }
  const code = typeof body.code === "string" ? body.code : "update_failed";
  const message =
    typeof body.error === "string" ? body.error : `Request failed (${response.status})`;
  return new UpdateApiError(code, response.status, message);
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