import { isContextOverflow } from "@earendil-works/pi-ai/compat";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { fetch as undiciFetch } from "undici";
import { shouldRegisterValue } from "../logging/redact.js";
import { createFreshDispatcher } from "../net/proxy.js";
import type { ProviderErrorDetail } from "../types/providerError.js";
import {
  classifyProviderError,
  isRetryableProviderError,
  safeIdentifier,
  scrubProviderText,
  shortProviderText,
} from "./providerError.js";

/** A failed model turn: the structured detail and the short text for the stage reason. */
export type ProviderFailure = { detail: ProviderErrorDetail; text: string };

export type ProviderProbe = {
  /** The failure of the last model turn, or undefined when it did not end on a provider error. */
  lastFailure(): ProviderFailure | undefined;
};

type Fetch = typeof globalThis.fetch;

type Transport = {
  status?: number;
  code?: string;
  causeCodes?: string[];
  requestId?: string;
  streamed?: boolean;
};

type AssistantMessage = {
  role?: unknown;
  stopReason?: unknown;
  errorMessage?: string;
  provider?: unknown;
  model?: unknown;
  diagnostics?: unknown;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
};

const SECRET_HEADERS = [
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cookie",
  "proxy-authorization",
  "cf-aig-authorization",
  "x-amz-security-token",
];
const REQUEST_ID_HEADERS = ["x-request-id", "request-id", "x-goog-request-id", "x-amzn-requestid", "cf-ray"];
const ERROR_BODY_MAX_CHARS = 16_000;
/**
 * Pi's adapters that send their requests through an injected `fetch`. Any other api (Google refuses one,
 * Bedrock ignores it, a custom api may forward to either) is left alone, and its failures are read from
 * the text.
 */
const APIS_WITH_FETCH = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "mistral-conversations",
  "pi-messages",
]);

function causeCodes(error: unknown): string[] {
  const codes = new Set<string>();
  const seen = new Set<unknown>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    const e = value as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof e.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(e.code)) codes.add(e.code);
    visit(e.cause);
    if (Array.isArray(e.errors)) e.errors.forEach(visit);
  };
  visit(error);
  return [...codes];
}

/** Header or key values as secrets to remove, each also without its auth scheme. */
function asSecrets(values: readonly unknown[]): string[] {
  const secrets: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    secrets.push(value, value.replace(/^(Bearer|Basic)\s+/i, ""));
  }
  return secrets.filter(shouldRegisterValue);
}

/** Longest first, so a secret that contains another is removed whole. */
function mergeSecrets(known: readonly string[], more: readonly string[]): string[] {
  return [...new Set([...known, ...more])].sort((a, b) => b.length - a.length);
}

function requestSecrets(url: string, init: RequestInit | undefined): string[] {
  const headers = new Headers(init?.headers);
  const values: unknown[] = SECRET_HEADERS.map((name) => headers.get(name));
  try {
    for (const [name, value] of new URL(url).searchParams) {
      if (/key|token|sig|auth/i.test(name)) values.push(value);
    }
  } catch {
    // not a URL: nothing to collect
  }
  return asSecrets(values);
}

/**
 * The credentials and configured headers a request will carry. Read before every call: some adapters
 * never use the injected `fetch`, and a custom provider's header names are not known in advance.
 */
async function configuredSecrets(session: AgentSession, model: unknown, apiKey: unknown): Promise<string[]> {
  const own = (model as { headers?: Record<string, unknown> }).headers ?? {};
  const values = [apiKey, ...Object.values(own)];
  try {
    const resolved = await session.modelRuntime.getAuth(model as never);
    values.push(resolved?.auth.apiKey, ...Object.values(resolved?.auth.headers ?? {}));
  } catch {
    // The request itself reports an auth failure.
  }
  return asSecrets(values);
}

/** A copy with every string in it scrubbed. */
function scrubDeep(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return scrubProviderText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, secrets));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, scrubDeep(child, secrets)]));
}

async function bodyErrorCode(response: Response, secrets: readonly string[]): Promise<string | undefined> {
  try {
    const text = await response.clone().text();
    if (text.length > ERROR_BODY_MAX_CHARS) return undefined;
    const body = JSON.parse(text) as { code?: unknown; error?: { code?: unknown; type?: unknown; status?: unknown } };
    const candidates = [body.error?.code, body.error?.type, body.error?.status, body.code];
    for (const candidate of candidates) {
      const code = safeIdentifier(candidate, secrets);
      if (code !== undefined) return code;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** The same response, telling `onError` when its body fails part way through. */
function watchBody(response: Response, onError: (error: unknown) => void): Response {
  if (response.body === null) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      } catch (error) {
        onError(error);
        controller.error(error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function fetchOnNewConnection(input: Parameters<Fetch>[0], init: RequestInit | undefined): Promise<Response> {
  const dispatcher = createFreshDispatcher();
  try {
    const response = await undiciFetch(input as never, { ...init, dispatcher } as never);
    return response as unknown as Response;
  } finally {
    // Graceful: waits for this request's body, then drops the connection.
    void dispatcher.close().catch(() => undefined);
  }
}

/**
 * Watch a session's provider requests. Pi records only the error text on a failed turn, so the status,
 * error codes and request id are taken from the transport here. It also applies Stageflow's retry policy
 * to Pi's auto-retry, and sends the request after a dropped connection over a new one.
 */
export function attachProviderProbe(session: AgentSession): ProviderProbe {
  let transport: Transport = {};
  let secrets: string[] = [];
  let needsNewConnection = false;
  let retries = 0;
  let failure: ProviderFailure | undefined;
  const failures = new WeakMap<object, ProviderFailure>();

  const createProbeFetch = (base: Fetch | undefined): Fetch => async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    secrets = mergeSecrets(secrets, requestSecrets(url, init));
    transport = {};
    const current = transport;
    let response: Response;
    try {
      response =
        base !== undefined
          ? await base(input, init)
          : needsNewConnection
            ? await fetchOnNewConnection(input, init)
            : await globalThis.fetch(input, init);
    } catch (error) {
      current.causeCodes = causeCodes(error);
      needsNewConnection = true;
      throw error;
    }
    needsNewConnection = false;
    const requestId = REQUEST_ID_HEADERS.map((name) => response.headers.get(name))
      .map((value) => safeIdentifier(value, secrets))
      .find((value) => value !== undefined);
    if (requestId !== undefined) current.requestId = requestId;
    if (!response.ok) {
      current.status = response.status;
      const code = await bodyErrorCode(response, secrets);
      if (code !== undefined) current.code = code;
      return response;
    }
    return watchBody(response, (error) => {
      current.streamed = true;
      current.causeCodes = causeCodes(error);
      needsNewConnection = true;
    });
  };
  // One function per base fetch: Pi's Anthropic adapter keeps a federated access token with the client it
  // built for a fetch, and a new function on each call would exchange a new token each time.
  const probeFetches = new Map<Fetch | undefined, Fetch>();
  const probeFetchFor = (base: Fetch | undefined): Fetch => {
    let probeFetch = probeFetches.get(base);
    if (probeFetch === undefined) probeFetches.set(base, (probeFetch = createProbeFetch(base)));
    return probeFetch;
  };

  const agent = session.agent;
  const streamFunction = agent?.streamFunction;
  // A scripted session in a test has no stream function: there is no transport to watch.
  if (agent && typeof streamFunction === "function") agent.streamFunction = async (model, context, options) => {
    transport = {};
    secrets = mergeSecrets(await configuredSecrets(session, model, options?.apiKey), []);
    if (!APIS_WITH_FETCH.has(model.api)) return streamFunction(model, context, options);
    const fetch = probeFetchFor((options as { fetch?: Fetch } | undefined)?.fetch);
    return streamFunction(model, context, { ...options, fetch } as typeof options);
  };

  const record = (message: AssistantMessage): ProviderFailure => {
    const known = failures.get(message);
    if (known !== undefined) return known;
    const usage = message.usage;
    const zeroUsage =
      !usage?.input && !usage?.output && !usage?.cacheRead && !usage?.cacheWrite;
    const errorClass = classifyProviderError({ ...transport, message: message.errorMessage });
    const code = transport.code ?? transport.causeCodes?.[0];
    const next: ProviderFailure = {
      detail: {
        class: errorClass,
        ...(transport.status !== undefined ? { status: transport.status } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(transport.causeCodes?.length ? { cause_codes: transport.causeCodes } : {}),
        ...(transport.requestId !== undefined ? { request_id: transport.requestId } : {}),
        provider: String(message.provider ?? session.model?.provider ?? "unknown"),
        model: String(message.model ?? session.model?.id ?? "unknown"),
        retries_used: retries,
        zero_usage: zeroUsage,
      },
      text: shortProviderText(message.errorMessage, secrets),
    };
    failures.set(message, next);
    return next;
  };

  // Pi retries by matching the error text; the policy here goes by class instead. The method is Pi's own
  // and private: `tests/agent.providerFailure.test.ts` fails if a Pi upgrade renames it.
  const internal = session as unknown as { _isRetryableError?: (message: AssistantMessage) => boolean };
  internal._isRetryableError = (message) => {
    if (message.stopReason !== "error") return false;
    const { detail } = record(message);
    if (!isRetryableProviderError(detail.class, detail.zero_usage)) return false;
    // Pi's check still vetoes a context overflow, which compaction handles.
    return !isContextOverflow(message as never, session.model?.contextWindow ?? 0);
  };

  session.subscribe((event) => {
    const raw = event as unknown as { type?: unknown; attempt?: number; message?: AssistantMessage };
    if (raw.type === "auto_retry_start") retries = raw.attempt ?? retries + 1;
    if (raw.type !== "message_end" || raw.message?.role !== "assistant") return;
    // Some adapters also record the error in diagnostics, on a turn that recovered too.
    if (raw.message.diagnostics !== undefined) {
      raw.message.diagnostics = scrubDeep(raw.message.diagnostics, secrets);
    }
    if (raw.message.stopReason !== "error") {
      failure = undefined;
      retries = 0;
      return;
    }
    failure = record(raw.message);
    // Before Pi writes the message to the session file.
    if (raw.message.errorMessage !== undefined) {
      raw.message.errorMessage = scrubProviderText(raw.message.errorMessage, secrets);
    }
  });

  return { lastFailure: () => failure };
}
