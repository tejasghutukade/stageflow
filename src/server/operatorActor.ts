import { requestAccess } from "../owner/access.js";
import { STAGEFLOW_CLIENT_HEADER } from "../telemetry/client.js";
import type { OperatorActor } from "../types/operatorActor.js";
import { getRequestAuth, type CallerSurface } from "./requestAuthContext.js";

function clientLabel(value: string | string[] | undefined): OperatorActor["client"] {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === "console" || raw === "cli" ? raw : undefined;
}

/** The current request's actor, as recorded on the run and in the audit log. */
export function requestOperatorActor(
  fallbackSurface: CallerSurface,
  headers: Record<string, string | string[] | undefined> = {},
): OperatorActor {
  const auth = getRequestAuth();
  const person = requestAccess().actor;
  const client = clientLabel(headers[STAGEFLOW_CLIENT_HEADER]);
  return {
    caller_id: auth?.caller_id ?? null,
    surface: auth?.surface ?? fallbackSurface,
    ...(client ? { client } : {}),
    ...(person ? { actor_id: person.id, ...(person.name !== undefined ? { actor_name: person.name } : {}) } : {}),
  };
}
