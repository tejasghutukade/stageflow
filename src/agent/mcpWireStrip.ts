/**
 * Guards the HTTP requests the MCP adapter makes. The adapter offers no fetch option, and it sends an entry's headers
 * with fetch defaults, so the guard wraps the process's `fetch` and acts only on requests that carry a registered
 * server's credentials: a redirect stays on the server's origin, and what was sent is removed from the body of a failed
 * response and from the text a successful MCP response holds for people, before the adapter can log it, cache it or
 * hand it on. Protocol data is never changed; tool results are stripped by `mcpResultStripExtension`.
 */
import { followSameOrigin } from "../config/mcpHttp.js";
import { mcpOAuthFetch } from "./mcpOAuthWire.js";
import { mcpOwnHeaderNames, mcpResultSecretValues, mcpSecretHeaderNames, scrubText } from "../config/mcpRedaction.js";

type Fetch = typeof globalThis.fetch;

type Guarded = {
  /** Headers a request to this origin may carry a credential in. */
  headers: Set<string>;
  /** The entries' own headers, which fetch would keep across origins. */
  custom: Set<string>;
  /** Where the sessions of these servers collect what was sent, for their tool results. */
  sent: Set<WeakRef<Set<string>>>;
};

/**
 * By origin, for the whole process like `fetch`. Values are held by the sessions and only referred to weakly here. A
 * request does not say whose it is, so sessions with a server on one origin also remove each other's values.
 */
const origins = new Map<string, Guarded>();
const MARK = Symbol.for("stageflow.mcpWireStrip");
const MIN_LENGTH = 8;

/** `sent` receives every credential sent to the server, also one that only a `!command` knows. */
export function guardMcpServerRequests(entry: Record<string, unknown>, sent?: Set<string>): void {
  if (typeof entry.url !== "string" || !URL.canParse(entry.url)) return;
  const origin = new URL(entry.url).origin;
  const guarded = origins.get(origin) ?? { headers: new Set(["authorization"]), custom: new Set(), sent: new Set() };
  origins.set(origin, guarded);
  for (const ref of guarded.sent) if (ref.deref() === undefined) guarded.sent.delete(ref);
  if (sent !== undefined) guarded.sent.add(new WeakRef(sent));
  for (const name of mcpSecretHeaderNames(entry.headers)) guarded.headers.add(name);
  for (const name of mcpOwnHeaderNames(entry.headers)) {
    if (name !== "authorization") guarded.custom.add(name);
  }
  installMcpFetchGuard();
}

export function installMcpFetchGuard(): void {
  const base = globalThis.fetch as Fetch & { [MARK]?: true };
  if (base[MARK]) return;
  globalThis.fetch = Object.assign(((input, init) =>
    mcpOAuthFetch(((i, o) => guardedFetch(base, i, o)) as Fetch, input, init)) as Fetch, { [MARK]: true });
}

async function guardedFetch(base: Fetch, input: Parameters<Fetch>[0], init?: RequestInit): Promise<Response> {
  const raw = input instanceof Request ? input.url : String(input);
  const guarded = URL.canParse(raw) ? origins.get(new URL(raw).origin) : undefined;
  if (guarded === undefined) return base(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const carried = [...guarded.headers].filter((name) => headers.has(name));
  const inUrl = mcpResultSecretValues({ url: raw }, []);
  const custom = [...guarded.custom].some((name) => headers.has(name));
  if (carried.length === 0 && inUrl.length === 0 && !custom) return base(input, init);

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

  for (const ref of guarded.sent) {
    const sink = ref.deref();
    if (sink !== undefined) for (const secret of secrets) sink.add(secret);
  }

  const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
  let response: Response;
  if (redirect === "follow" && custom) {
    const request = new Request(input, init);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    response = await followSameOrigin(base, new URL(request.url), {
      method: request.method,
      headers: request.headers,
      // Not `request.signal`: that follows the caller's only while `request` is alive, and the response outlives it.
      signal: init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined,
      ...(body !== undefined ? { body } : {}),
    });
  } else {
    response = await base(input, init);
  }
  return secrets.size > 0 ? stripResponse(response, [...secrets]) : response;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Schema keywords whose value is data, not description. */
const SCHEMA_DATA = new Set(["default", "enum", "const", "examples", "example", "_meta"]);
/** Schema keywords whose keys are names, which may be any word. */
const SCHEMA_NAMES = new Set(["properties", "patternProperties", "$defs", "definitions"]);

/** Strips the `description` and `title` texts under `node`, in place. Says whether one changed. */
function scrubDescriptions(node: unknown, secrets: readonly string[]): boolean {
  let changed = false;
  if (Array.isArray(node)) {
    for (const item of node) changed = scrubDescriptions(item, secrets) || changed;
    return changed;
  }
  if (!isObject(node)) return false;
  for (const [key, value] of Object.entries(node)) {
    if ((key === "description" || key === "title") && typeof value === "string") {
      changed = scrubField(node, key, secrets) || changed;
    } else if (SCHEMA_NAMES.has(key) && isObject(value)) {
      changed = scrubDescriptions(Object.values(value), secrets) || changed;
    } else if (!SCHEMA_DATA.has(key)) {
      changed = scrubDescriptions(value, secrets) || changed;
    }
  }
  return changed;
}

function scrubField(node: Json, key: string, secrets: readonly string[]): boolean {
  const value = node[key];
  if (typeof value !== "string") return false;
  const stripped = scrubText(value, secrets);
  node[key] = stripped;
  return stripped !== value;
}

/** The text a JSON-RPC message of an MCP server holds for people. Every other field is protocol data. */
function scrubMessage(message: unknown, secrets: readonly string[]): boolean {
  if (Array.isArray(message)) return message.map((item) => scrubMessage(item, secrets)).includes(true);
  if (!isObject(message) || message.jsonrpc !== "2.0") return false;
  let changed = isObject(message.error) && scrubField(message.error, "message", secrets);
  const result = message.result;
  if (!isObject(result)) return changed;
  for (const key of ["instructions", "description"]) changed = scrubField(result, key, secrets) || changed;
  for (const key of ["serverInfo", "tools", "prompts", "resources", "resourceTemplates"]) {
    changed = scrubDescriptions(result[key], secrets) || changed;
  }
  return changed;
}

/** The JSON text with its descriptions stripped, or undefined when it stays as it is. */
function scrubbedJson(text: string, secrets: readonly string[]): string | undefined {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return undefined;
  }
  return scrubMessage(message, secrets) ? JSON.stringify(message) : undefined;
}

/** One server-sent event. Only a `message` event holds JSON-RPC; an `endpoint` event is an address. */
function scrubbedEvent(event: string, secrets: readonly string[]): string {
  const lines = event.split(/(?<=\n|\r(?!\n))/);
  const name = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
  if (name !== undefined && name !== "" && name !== "message") return event;
  const isData = (line: string) => line.startsWith("data:");
  const data = lines.filter(isData).map((line) => line.slice(5).replace(/^ /, "").replace(/[\r\n]+$/, ""));
  const stripped = data.length > 0 ? scrubbedJson(data.join("\n"), secrets) : undefined;
  if (stripped === undefined) return event;
  const first = lines.findIndex(isData);
  const end = /[\r\n]*$/.exec(lines[first]!)![0];
  return lines
    .map((line, at) => (at === first ? `data: ${stripped}${end}` : isData(line) ? "" : line))
    .join("");
}

/** The blank line that ends an event. */
const EVENT_END = /\r\n\r\n|\r\n\n|\n\r\n|\n\n|\r\r/;

/** An event stream is stripped event by event, so events still arrive as they are sent. */
function strippedEvents(secrets: readonly string[]): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  return new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      for (let end = EVENT_END.exec(pending); end !== null; end = EVENT_END.exec(pending)) {
        const length = end.index + end[0].length;
        controller.enqueue(encoder.encode(scrubbedEvent(pending.slice(0, length), secrets)));
        pending = pending.slice(length);
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending !== "") controller.enqueue(encoder.encode(scrubbedEvent(pending, secrets)));
    },
  });
}

/**
 * The response without what was sent to the server. A failed one is stripped as text. A successful one is touched only
 * where it is an MCP message, so another API on the same origin, or a file, arrives as it was sent.
 */
async function stripResponse(response: Response, secrets: readonly string[]): Promise<Response> {
  if (response.body === null) return response;
  const type = response.headers.get("content-type") ?? "";
  if (response.ok) {
    if (type.includes("text/event-stream")) return withBody(response, response.body.pipeThrough(strippedEvents(secrets)));
    if (!type.includes("application/json")) return response;
  }
  const bytes = await response.arrayBuffer();
  const text = new TextDecoder().decode(bytes);
  const stripped = response.ok ? scrubbedJson(text, secrets) : scrubText(text, secrets);
  return withBody(response, stripped === undefined || stripped === text ? bytes : stripped);
}

function withBody(response: Response, body: BodyInit): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const stripped = new Response(body, { status: response.status, statusText: response.statusText, headers });
  // The SSE client resolves the server's message endpoint against this.
  Object.defineProperty(stripped, "url", { value: response.url });
  return stripped;
}
