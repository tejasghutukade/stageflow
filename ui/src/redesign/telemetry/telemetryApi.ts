import { authorizationHeaders, notifyControlTokenRequired } from "../../api/controlToken";
import type { TelemetryHostState } from "./telemetryPanelModel";

export const TELEMETRY_PROMPT_VERSION = 1;

export type TelemetryLock = "env" | "ci" | null;

export type TelemetryConsentState = {
  enabled: boolean;
  storedEnabled: boolean;
  locked: TelemetryLock;
  forcedOn: boolean;
  installId: string;
  promptedVersion: number | null;
  decidedAt: string | null;
};

export class TelemetryApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "TelemetryApiError";
    this.code = code;
    this.status = status;
  }
}

const ROOT = "/api/telemetry";

async function readError(response: Response): Promise<TelemetryApiError> {
  let body: { code?: unknown; error?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // not JSON
  }
  const code = typeof body.code === "string" ? body.code : "TELEMETRY_FAILED";
  const message =
    typeof body.error === "string" ? body.error : `Request failed (${response.status})`;
  return new TelemetryApiError(code, response.status, message);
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

export async function getTelemetryConsent(): Promise<TelemetryHostState> {
  const response = await call(ROOT);
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as TelemetryHostState;
}

export async function putTelemetryConsent(input: {
  enabled: boolean;
  promptedVersion?: number;
}): Promise<TelemetryConsentState> {
  const response = await call(ROOT, {
    method: "PUT",
    body: JSON.stringify(input),
  });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as TelemetryConsentState;
}

export async function resetTelemetryInstallId(): Promise<TelemetryConsentState> {
  const response = await call(`${ROOT}/reset-id`, { method: "POST" });
  if (response.status === 401) notifyControlTokenRequired();
  if (!response.ok) throw await readError(response);
  return (await response.json()) as TelemetryConsentState;
}
