/** What the two kinds of stored sign-in share: the adapter's files and an injected grant store. */
import { isBlockedMcpHost } from "../mcpRedaction.js";

/** `reconnect_needed`: the authorization server refused the stored grant, so a person has to sign in again. */
export type McpOAuthStatus = "authenticated" | "expired" | "not_authenticated" | "reconnect_needed";

export type McpGrantTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
};

export type McpRevocation = {
  /** `none`: there was no grant to revoke. */
  revocation: "revoked" | "unsupported" | "failed" | "none";
  /** What the person still has to do. */
  message?: string;
};

export const words = (scope: string | undefined): string[] => (scope ?? "").split(/\s+/).filter(Boolean);

/** Sign-in attempts that may ask for a noted scope before it is given up, in case the authorization server rejects it. */
export const WIDER_SCOPE_ATTEMPTS = 3;

export function issuersMatch(left: string, right: string): boolean {
  return left === right || left.replace(/\/$/, "") === right.replace(/\/$/, "");
}

export function endpointsMatch(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return left === right;
  }
}

export function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    const record = value as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    if (typeof record.code === "string") codes.push(record.code);
    if (typeof record.name === "string") codes.push(record.name);
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) walk(item);
    }
    walk(record.cause);
  };
  walk(error);
  return codes;
}

export function isMcpConnectFailure(error: unknown): boolean {
  const codes = errorCodes(error);
  if (codes.some((code) => ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "TimeoutError"].includes(code))) {
    return true;
  }
  return codes.some((code) => /CERT_|TLS|SSL|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO/.test(code));
}

export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function canReceiveTokens(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  if (isBlockedMcpHost(url.hostname)) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}

/**
 * RFC 7009, the refresh token first. A redirect is not followed: the token is in the body. The answer for the refresh
 * token decides: a server may refuse to revoke access tokens, which expire on their own.
 */
export async function revokeAtServer(
  endpoint: string,
  client: { clientId?: string; clientSecret?: string },
  tokens: McpGrantTokens,
): Promise<boolean> {
  const answers: boolean[] = [];
  for (const [token, hint] of [[tokens.refreshToken, "refresh_token"], [tokens.accessToken, "access_token"]] as const) {
    if (token === undefined) continue;
    const body = new URLSearchParams({ token, token_type_hint: hint });
    if (client.clientId !== undefined) body.set("client_id", client.clientId);
    if (client.clientSecret !== undefined) body.set("client_secret", client.clientSecret);
    try {
      const response = await fetch(endpoint, { method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      answers.push(response.ok);
    } catch {
      answers.push(false);
    }
  }
  return answers[0] ?? false;
}

