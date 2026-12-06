import { Effect } from "effect";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runEffect } from "../effect/runEffect.js";

export type Json = (res: ServerResponse, status: number, body: unknown) => void;

export function runsGetCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

export class HttpBodyError extends Error {
  constructor(
    readonly status: 400 | 404 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpBodyError";
  }
}

export async function readBodyBytes(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpBodyError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > maxBytes) {
      throw new HttpBodyError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<unknown> {
  const raw = await readBodyBytes(req, maxBytes);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpBodyError(400, "invalid_json", "Request body is not valid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new HttpBodyError(400, "invalid_body", "Request body must be a JSON object");
  }
  return parsed;
}

export function decodePathSegment(raw: string | undefined): string {
  try {
    return decodeURIComponent(raw ?? "");
  } catch {
    throw new HttpBodyError(400, "invalid_path", "Malformed percent-encoding in request path");
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
