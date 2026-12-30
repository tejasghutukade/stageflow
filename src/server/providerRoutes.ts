import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import {
  defaultContext,
  detectPiHome,
  getAuthStatus,
  listProviders,
  loginWithApiKey,
  logoutProvider,
  ProviderAuthError,
  type ProviderAuthContext,
} from "../agent/providerAuth.js";
import { runEffect } from "../effect/runEffect.js";
import { mapProviderAuthError } from "../agent/providerInspect.js";
import type { OAuthLoginSessionManager } from "../agent/oauthSessionManager.js";
import { isHostedConsole } from "./hostedConsole.js";
import { decodePathSegment, HttpBodyError } from "./routeSupport.js";
import { capabilityDisabledBody, isCapabilityEnabled } from "./hostCapabilities.js";

function providerCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof ProviderAuthError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

export type ProviderRoutesCtx = {
  cwd: string;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  providerAuthContext?: ProviderAuthContext;
  oauthSessions: OAuthLoginSessionManager;
  /** Called after a provider login succeeds (API key saved, or an OAuth session completed). */
  onProviderConnected?: () => void;
};

export async function handleProviderRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ProviderRoutesCtx,
): Promise<boolean> {
  const { cwd, readJsonBody, json, oauthSessions } = ctx;
  const authCtx = ctx.providerAuthContext ?? defaultContext;
  const method = req.method ?? "GET";
  const rawUrl = req.url ?? "/";
  const pathname = new URL(rawUrl, "http://localhost").pathname;

  // With provider setup off, only the read-only list stays; everything else under /api/providers/ is setup.
  if (pathname.startsWith("/api/providers/") && !isCapabilityEnabled("provider_setup")) {
    json(res, 403, capabilityDisabledBody("provider_setup"));
    return true;
  }

  if (method === "GET" && pathname === "/api/providers/detect") {
    try {
      json(res, 200, await detectPiHome(cwd));
    } catch (err) {
      const mapped = mapProviderAuthError(err);
      json(res, mapped.status, mapped.body);
    }
    return true;
  }

  if (method === "GET" && pathname === "/api/providers") {
    try {
      json(res, 200, await providerCall(() => listProviders(cwd, authCtx)));
    } catch (err) {
      const mapped = mapProviderAuthError(err);
      json(res, mapped.status, mapped.body);
    }
    return true;
  }

  const providerAuthMatch = pathname.match(/^\/api\/providers\/([^/]+)\/auth$/);
  if (method === "GET" && providerAuthMatch) {
    const providerId = decodePathSegment(providerAuthMatch[1] ?? "");
    try {
      json(res, 200, {
        provider: await providerCall(() => getAuthStatus(cwd, providerId, authCtx)),
      });
    } catch (err) {
      const mapped = mapProviderAuthError(err);
      json(res, mapped.status, mapped.body);
    }
    return true;
  }

  const providerLoginMatch = pathname.match(
    /^\/api\/providers\/([^/]+)\/login$/,
  );
  if (method === "POST" && providerLoginMatch) {
    const providerId = decodePathSegment(providerLoginMatch[1] ?? "");
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const record =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const authType = record.authType;
    if (authType === "oauth") {
      try {
        const session = await providerCall(() =>
          oauthSessions.start(cwd, providerId, authCtx, {
            hosted: isHostedConsole(),
          }),
        );
        json(res, 200, { ok: true, session });
      } catch (err) {
        const mapped = mapProviderAuthError(err);
        json(res, mapped.status, mapped.body);
      }
      return true;
    }
    if (authType !== "api_key") {
      json(res, 400, { error: 'authType must be "api_key" or "oauth"' });
      return true;
    }
    const apiKey = record.apiKey;
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      json(res, 400, { error: "apiKey is required" });
      return true;
    }
    try {
      const provider = await providerCall(() =>
        loginWithApiKey(cwd, providerId, apiKey, authCtx),
      );
      ctx.onProviderConnected?.();
      json(res, 200, { ok: true, provider });
    } catch (err) {
      const mapped = mapProviderAuthError(err);
      json(res, mapped.status, mapped.body);
    }
    return true;
  }

  const providerLoginSessionMatch = pathname.match(
    /^\/api\/providers\/([^/]+)\/login\/([^/]+)(?:\/(answer|cancel))?$/,
  );
  if (providerLoginSessionMatch) {
    const providerId = decodePathSegment(providerLoginSessionMatch[1] ?? "");
    const sessionId = decodePathSegment(providerLoginSessionMatch[2] ?? "");
    const action = providerLoginSessionMatch[3];

    if (method === "GET" && action === undefined) {
      const session = oauthSessions.get(sessionId);
      if (!session || session.providerId !== providerId) {
        json(res, 404, { error: "Login session not found" });
        return true;
      }
      if (session.status === "completed") ctx.onProviderConnected?.();
      json(res, 200, { session });
      return true;
    }

    if (method === "POST" && action === "answer") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err instanceof HttpBodyError && err.status === 413) throw err;
        json(res, 400, { error: "Invalid JSON body" });
        return true;
      }
      const record =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const value = record.value;
      if (typeof value !== "string") {
        json(res, 400, { error: "value is required" });
        return true;
      }
      try {
        const existing = oauthSessions.get(sessionId);
        if (!existing || existing.providerId !== providerId) {
          json(res, 404, { error: "Login session not found" });
          return true;
        }
        const session = oauthSessions.answer(sessionId, value);
        json(res, 200, { ok: true, session });
      } catch (err) {
        const mapped = mapProviderAuthError(err);
        json(res, mapped.status, mapped.body);
      }
      return true;
    }

    if (method === "POST" && action === "cancel") {
      try {
        await readJsonBody(req);
      } catch {
        // empty body ok
      }
      try {
        const existing = oauthSessions.get(sessionId);
        if (!existing || existing.providerId !== providerId) {
          json(res, 404, { error: "Login session not found" });
          return true;
        }
        const session = oauthSessions.cancel(sessionId);
        json(res, 200, { ok: true, session });
      } catch (err) {
        const mapped = mapProviderAuthError(err);
        json(res, mapped.status, mapped.body);
      }
      return true;
    }
  }

  const providerLogoutMatch = pathname.match(
    /^\/api\/providers\/([^/]+)\/logout$/,
  );
  if (method === "POST" && providerLogoutMatch) {
    const providerId = decodePathSegment(providerLogoutMatch[1] ?? "");
    try {
      await readJsonBody(req);
    } catch {
      // empty body ok
    }
    try {
      const provider = await providerCall(() =>
        logoutProvider(cwd, providerId, authCtx),
      );
      json(res, 200, { ok: true, provider });
    } catch (err) {
      const mapped = mapProviderAuthError(err);
      json(res, mapped.status, mapped.body);
    }
    return true;
  }

  return false;
}
