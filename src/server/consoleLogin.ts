import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isLoopbackRemoteAddress } from "./allowedHosts.js";

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

const WINDOW_MS = 60_000;
const MAX_FAILURES = 10;
const MAX_BODY_BYTES = 4096;
const TTL_MS = 60_000;
const MAX_CODES = 5;

type Entry = { code: string; expiresAt: number };

class BodyTooLargeError extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export type ConsoleLogin = {
  mint(now?: number): string;
  redeem(code: string, now?: number): boolean;
  handleLogin(req: IncomingMessage, res: ServerResponse, getToken: () => string | undefined): Promise<void>;
  handleMint(req: IncomingMessage, res: ServerResponse): void;
};

/** Failure window and one-time codes for one Host. */
export function createConsoleLogin(): ConsoleLogin {
  const failures: number[] = [];
  const codes: Entry[] = [];

  function recentFailures(now: number): number {
    const live = failures.filter((at) => now - at < WINDOW_MS);
    failures.length = 0;
    failures.push(...live);
    return failures.length;
  }

  function mint(now: number = Date.now()): string {
    const code = randomBytes(16).toString("hex");
    const live = codes.filter((entry) => entry.expiresAt > now);
    live.push({ code, expiresAt: now + TTL_MS });
    while (live.length > MAX_CODES) live.shift();
    codes.length = 0;
    codes.push(...live);
    return code;
  }

  function redeem(code: string, now: number = Date.now()): boolean {
    const index = codes.findIndex((entry) => entry.code === code && entry.expiresAt > now);
    if (index < 0) return false;
    codes.splice(index, 1);
    return true;
  }

  return {
    mint,
    redeem,
    async handleLogin(req, res, getToken) {
      if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
        json(res, 403, { error: "loopback only" });
        return;
      }
      let body: unknown;
      try {
        body = await readJson(req);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          json(res, 413, { error: "request too large" });
          if (typeof req.destroy === "function") req.destroy();
          return;
        }
        body = undefined;
      }
      const code =
        body !== null && typeof body === "object" && "code" in body
          ? (body as { code?: unknown }).code
          : undefined;
      const token = getToken();
      if (typeof code === "string" && token !== undefined && token.length > 0 && redeem(code)) {
        json(res, 200, { token });
        return;
      }
      const now = Date.now();
      if (recentFailures(now) >= MAX_FAILURES) {
        json(res, 429, { error: "too many requests" });
        return;
      }
      failures.push(now);
      json(res, 401, { error: "unauthorized" });
    },
    handleMint(_req, res) {
      json(res, 200, { code: mint() });
    },
  };
}
