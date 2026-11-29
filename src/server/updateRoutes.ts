import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import type { UpdateService } from "../update/updateService.js";

type Json = (res: ServerResponse, status: number, body: unknown) => void;

export async function handleUpdateRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  res: ServerResponse,
  json: Json,
  service: UpdateService | undefined,
  reqUrl?: URL,
): Promise<boolean> {
  if (
    pathname !== "/api/update" &&
    pathname !== "/api/update/check" &&
    pathname !== "/api/update/preflight"
  ) {
    return false;
  }
  if (service === undefined) {
    json(res, 503, { code: "update_unavailable" });
    return true;
  }
  if (pathname === "/api/update" && method === "GET") {
    json(res, 200, service.getStatus());
    return true;
  }
  if (pathname === "/api/update/check" && method === "POST") {
    const result = await service.checkNow();
    if (result.rateLimited) {
      json(res, 429, { code: "update_check_rate_limited", status: result.status });
      return true;
    }
    json(res, 200, result.status);
    return true;
  }
  if (pathname === "/api/update/preflight" && method === "GET") {
    const version = reqUrl?.searchParams.get("version")?.trim() ?? "";
    if (!version) {
      json(res, 400, { code: "update_version_mismatch" });
      return true;
    }
    const outcome = await service.preflight(version);
    if (outcome.status === 409) {
      json(res, 409, { code: outcome.code });
      return true;
    }
    json(res, 200, outcome.body);
    return true;
  }
  json(res, 405, { error: "Method not allowed" });
  return true;
}