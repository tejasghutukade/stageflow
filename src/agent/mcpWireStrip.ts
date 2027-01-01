/**
 * Guards the HTTP requests the MCP adapter makes. The adapter offers no fetch option, and it sends an entry's headers
 * with fetch defaults, so the guard wraps the process's `fetch` and acts only on requests that carry a registered
 * server's credentials: a redirect stays on the server's origin, and what was sent is removed from the response before
 * the adapter can log it, cache it or hand it on.
 */
import { followSameOrigin } from "../config/mcpHttp.js";
import { mcpResultSecretValues, mcpSecretHeaderNames, scrubText } from "../config/mcpRedaction.js";

type Fetch = typeof globalThis.fetch;

type Guarded = {
  /** Headers a request to this origin may carry a credential in. */
  headers: Set<string>;
  /** Those of them fetch would keep across origins. */
  custom: Set<string>;
};

/** Header names by origin, for the whole process like `fetch`. No values, so nothing of an owner's is kept. */

const origins = new Map<string, Guarded>();
const MARK = Symbol.for("stageflow.mcpWireStrip");
const MIN_LENGTH = 8;

export function guardMcpServerRequests(entry: Record<string, unknown>): void {
  if (typeof entry.url !== "string" || !URL.canParse(entry.url)) return;
  const origin = new URL(entry.url).origin;
  const guarded = origins.get(origin) ?? { headers: new Set(["authorization"]), custom: new Set() };
  origins.set(origin, guarded);
  for (const name of mcpSecretHeaderNames(entry.headers)) {
    guarded.headers.add(name);
    if (name !== "authorization") guarded.custom.add(name);
  }
  install();
}

function install(): void {
  const base = globalThis.fetch as Fetch & { [MARK]?: true };
  if (base[MARK]) return;
  globalThis.fetch = Object.assign(((input, init) => guardedFetch(base, input, init)) as Fetch, { [MARK]: true });
}

async function guardedFetch(base: Fetch, input: Parameters<Fetch>[0], init?: RequestInit): Promise<Response> {
  const raw = input instanceof Request ? input.url : String(input);
  const guarded = URL.canParse(raw) ? origins.get(new URL(raw).origin) : undefined;
  if (guarded === undefined) return base(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const carried = [...guarded.headers].filter((name) => headers.has(name));
  const inUrl = mcpResultSecretValues({ url: raw }, []);
  if (carried.length === 0 && inUrl.length === 0) return base(input, init);

  const secrets = new Set(inUrl);
  for (const name of carried) {
    const value = headers.get(name)!;
    for (const form of [value, value.replace(/^(?:Bearer|Basic|Token)\s+/i, "")]) {
      // As sent, and as a JSON body would hold it.
      for (const secret of [form, JSON.stringify(form).slice(1, -1)]) {
        if (secret.length >= MIN_LENGTH) secrets.add(secret);
      }
    }
  }

  const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
  let response: Response;
  if (redirect === "follow" && carried.some((name) => guarded.custom.has(name))) {
    const request = new Request(input, init);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    response = await followSameOrigin(base, new URL(request.url), {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      ...(body !== undefined ? { body } : {}),
    });
  } else {
    response = await base(input, init);
  }
  return secrets.size > 0 ? stripResponse(response, [...secrets]) : response;
}

/** An event stream is stripped line by line, so events still arrive as they are sent. */
function strippedLines(secrets: readonly string[]): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  return new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const end = pending.lastIndexOf("\n") + 1;
      if (end === 0) return;
      controller.enqueue(encoder.encode(scrubText(pending.slice(0, end), secrets)));
      pending = pending.slice(end);
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending !== "") controller.enqueue(encoder.encode(scrubText(pending, secrets)));
    },
  });
}

async function stripResponse(response: Response, secrets: readonly string[]): Promise<Response> {
  if (response.body === null) return response;
  const body = response.headers.get("content-type")?.includes("text/event-stream")
    ? response.body.pipeThrough(strippedLines(secrets))
    : scrubText(await response.text(), secrets);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const stripped = new Response(body, { status: response.status, statusText: response.statusText, headers });
  // The SSE client resolves the server's message endpoint against this.
  Object.defineProperty(stripped, "url", { value: response.url });
  return stripped;
}
