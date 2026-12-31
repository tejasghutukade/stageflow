import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { EmailAccounts } from "../email/accounts.js";
import { EmailError, type EmailMailbox } from "../email/port.js";
import type { EmailTriggers } from "../email/triggers.js";
import { runEffect } from "../effect/runEffect.js";
import { decodePathSegment } from "./routeSupport.js";

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function emailCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof EmailError ? cause : cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 32768) throw new EmailError("EMAIL_RESOURCE_LIMIT");
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new EmailError("EMAIL_INVALID_INPUT");
  }
}

export async function handleEmailRoutes(
  req: IncomingMessage, res: ServerResponse, pathname: string,
  accounts: EmailAccounts, mailbox: EmailMailbox,
  triggers?: EmailTriggers,
): Promise<void> {
  try {
    await accounts.open();
    const method = req.method ?? "GET";
    if (triggers) {
      if (["/api/email/replay/preview", "/api/email/replay/execute"].includes(pathname) && method === "POST") {
        json(res, 200, await emailCall(async () => triggers.replay(await body(req), pathname.endsWith("execute")))); return;
      }
      const triggerMatch = pathname.match(/^\/api\/email\/triggers\/([^/]+)$/);
      if (pathname === "/api/email/triggers" && method === "GET") { json(res, 200, { triggers: await triggers.list() }); return; }
      if (pathname === "/api/email/triggers" && method === "POST") { json(res, 201, await emailCall(async () => triggers.create(await body(req)))); return; }
      if (pathname === "/api/email/dispatches" && method === "GET") { json(res, 200, { dispatches: await triggers.history() }); return; }
      if (pathname === "/api/email/dispatches/health" && method === "GET") { json(res, 200, await triggers.health()); return; }
      const dispatchMatch = pathname.match(/^\/api\/email\/dispatches\/([^/]+)\/(resume|cancel)$/);
      if (dispatchMatch && method === "POST") {
        const input = await body(req);
        if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new EmailError("EMAIL_INVALID_INPUT");
        const key = decodePathSegment(dispatchMatch[1]);
        if (dispatchMatch[2] === "resume") json(res, 200, await triggers.resume(key));
        else { await triggers.cancel(key); json(res, 200, { cancelled: true }); }
        return;
      }
      if (triggerMatch) {
        const id = decodePathSegment(triggerMatch[1]);
        if (method === "GET") { json(res, 200, await triggers.get(id)); return; }
        if (method === "PATCH") { json(res, 200, await emailCall(async () => triggers.update(id, await body(req)))); return; }
        if (method === "DELETE") { await triggers.remove(id); json(res, 200, { removed: true }); return; }
      }
    }
    if (["/api/email/events", "/api/email/watchers"].includes(pathname) && method === "GET") {
      const adapter = mailbox as EmailMailbox & { events?: { load(): Promise<void>; list(): unknown[]; health(): unknown[] } };
      await adapter.events?.load();
      json(res, 200, pathname.endsWith("events") ? { events: adapter.events?.list() ?? [] } : { watchers: adapter.events?.health() ?? [] });
      return;
    }
    if (pathname === "/api/email/submissions" && method === "GET") {
      const adapter = mailbox as EmailMailbox & { submissions?: { list(): Promise<unknown[]> } };
      json(res, 200, { submissions: await adapter.submissions?.list() ?? [] });
      return;
    }
    const match = pathname.match(/^\/api\/email\/accounts\/([^/]+)(?:\/(test|health))?$/);
    if (pathname === "/api/email/accounts" && method === "GET") {
      json(res, 200, { accounts: accounts.list() });
      return;
    }
    if (pathname === "/api/email/accounts" && method === "POST") {
      json(res, 201, await accounts.create(await body(req)));
      return;
    }
    if (match) {
      const accountId = decodePathSegment(match[1]);
      if (!match[2] && method === "GET") {
        json(res, 200, accounts.get(accountId, false));
        return;
      }
      if (!match[2] && method === "PATCH") {
        json(res, 200, await accounts.update(accountId, await body(req)));
        return;
      }
      if (!match[2] && method === "DELETE") {
        await accounts.remove(accountId);
        json(res, 200, { removed: true });
        return;
      }
      if (match[2] === "health" && method === "GET") {
        json(res, 200, { health: accounts.health(accountId) ?? null });
        return;
      }
      if (match[2] === "test" && method === "POST") {
        const input = await body(req) as { protocol?: unknown };
        if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).some(key => key !== "protocol") ||
          (input.protocol !== undefined && !["imap", "smtp", "both"].includes(String(input.protocol)))) {
          throw new EmailError("EMAIL_INVALID_INPUT");
        }
        json(res, 200, await emailCall(() => mailbox.testAccount(accountId, input.protocol as "imap" | "smtp" | "both" | undefined)));
        return;
      }
    }
    json(res, 404, { error: "Not found" });
  } catch (error) {
    const fault = error instanceof EmailError ? error : new EmailError("EMAIL_CONNECTION_FAILED", true);
    const status = fault.code === "EMAIL_ACCOUNT_NOT_FOUND" ? 404 :
      fault.code === "EMAIL_ACCOUNT_DISABLED" ? 409 :
      fault.code === "EMAIL_RESOURCE_LIMIT" ? 413 : 400;
    json(res, status, { error: fault.code, code: fault.code, retryable: fault.retryable, ...(fault.unsupportedFields ? { unsupportedFields: fault.unsupportedFields } : {}) });
  }
}
