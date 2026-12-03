import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { UpdateService } from "../update/updateService.js";

function updateCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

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
    pathname !== "/api/update/preflight" &&
    pathname !== "/api/update/apply" &&
    pathname !== "/api/update/cancel" &&
    pathname !== "/api/update/skip" &&
    pathname !== "/api/update/settings"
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
    const result = await updateCall(() => service.checkNow());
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
    const outcome = await updateCall(() => service.preflight(version));
    if (outcome.status === 409) {
      json(res, 409, { code: outcome.code });
      return true;
    }
    json(res, 200, outcome.body);
    return true;
  }
  if (pathname === "/api/update/apply" && method === "POST") {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      json(res, 400, { code: "update_version_mismatch" });
      return true;
    }
    const result = await updateCall(() => service.apply(body));
    if (result.status === 202) {
      json(res, 202, result.apply);
      return true;
    }
    json(res, result.status, result.body);
    return true;
  }
  if (pathname === "/api/update/cancel" && method === "POST") {
    const result = await updateCall(() => service.cancelApply());
    if (result.status === 200) {
      json(res, 200, { apply: result.apply, lastOutcome: result.lastOutcome });
      return true;
    }
    json(res, result.status, result.body);
    return true;
  }
  if (pathname === "/api/update/skip" && method === "POST") {
    const result = service.skipLatest();
    if (!result.ok) {
      json(res, 400, { code: result.code });
      return true;
    }
    json(res, 200, result.status);
    return true;
  }
  if (pathname === "/api/update/skip" && method === "DELETE") {
    json(res, 200, service.unskip());
    return true;
  }
  if (pathname === "/api/update/settings" && method === "PUT") {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      json(res, 400, { code: "update_check_setting_invalid" });
      return true;
    }
    const record = body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
    const checksEnabled = record?.checksEnabled;
    if (typeof checksEnabled !== "boolean") {
      json(res, 400, { code: "update_check_setting_invalid" });
      return true;
    }
    json(res, 200, service.setUpdateCheckEnabled(checksEnabled));
    return true;
  }
  json(res, 405, { error: "Method not allowed" });
  return true;
}