import { redactString } from "../logging/redact.js";
import { scrubSecrets } from "../compaction/scrub.js";
import type { ProviderErrorClass } from "../types/providerError.js";

export type ProviderErrorSignals = {
  status?: number;
  /** The provider's own error code or type, from the error response. */
  code?: string;
  causeCodes?: readonly string[];
  /** The error text Pi recorded on the assistant message. */
  message?: string;
  /** The response had started streaming when the failure happened. */
  streamed?: boolean;
};

const QUOTA_TEXT = /insufficient[_ ]quota|quota exceeded|out of budget|insufficient (credits|balance)|usage limit|billing|UsageLimitError/i;
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENODATA"]);
const RESET_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "UND_ERR_SOCKET", "ENETRESET", "ENETUNREACH", "EHOSTUNREACH"]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|EPROTO$|HOSTNAME_MISMATCH$)/;

function classifyStatus(status: number, text: string): ProviderErrorClass {
  if (status === 402) return "quota_or_budget";
  if (status === 429) return QUOTA_TEXT.test(text) ? "quota_or_budget" : "rate_limit";
  if (status === 401 || status === 403) return QUOTA_TEXT.test(text) ? "quota_or_budget" : "auth";
  if (status === 404) return "model_not_found";
  if (status === 408) return "network_timeout";
  if (status >= 500) return "provider_5xx";
  return "bad_request";
}

export function classifyProviderError(signals: ProviderErrorSignals): ProviderErrorClass {
  const text = `${signals.code ?? ""} ${signals.message ?? ""}`;
  if (signals.status !== undefined && signals.status >= 400) return classifyStatus(signals.status, text);
  const codes = signals.causeCodes ?? [];
  if (codes.some((code) => DNS_CODES.has(code))) return "dns";
  if (codes.some((code) => TLS_CODE.test(code))) return "tls";
  if (signals.streamed === true) return "stream_interrupted";
  if (codes.some((code) => TIMEOUT_CODES.has(code))) return "network_timeout";
  if (codes.some((code) => RESET_CODES.has(code))) return "network_reset";

  if (QUOTA_TEXT.test(text)) return "quota_or_budget";
  const leading = /^\s*(?:Error:\s*)?([45]\d\d)\b/.exec(signals.message ?? "");
  if (leading) return classifyStatus(Number(leading[1]), text);
  // Google's SDK reports the error response as the text: JSON with the status in `error.code`.
  const inBody = /^\s*(?:got status: \w+\.\s*)?\{[\s\S]*?"code"\s*:\s*([45]\d\d)\b/.exec(signals.message ?? "");
  if (inBody) return classifyStatus(Number(inBody[1]), text);
  if (/rate.?limit|too many requests|resource.?exhausted/i.test(text)) return "rate_limit";
  if (/overloaded|server.?error|internal.?error|service.?unavailable|provider.?returned.?error|high demand|you can retry your request|try your request again|please retry your request/i.test(text)) {
    return "provider_5xx";
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return "dns";
  if (/certificate|\bTLS\b|\bSSL\b/i.test(text)) return "tls";
  if (/no api key|api key.*(invalid|not valid)|invalid.*api key|unauthorized|authentication/i.test(text)) return "auth";
  if (/model.*(not found|does not exist)|no endpoints found/i.test(text)) return "model_not_found";
  if (/stream ended|ended without|without finish_reason|terminated|premature close|finish_reason: network_error/i.test(text)) {
    return "stream_interrupted";
  }
  if (/timed? ?out|timeout/i.test(text)) return "network_timeout";
  if (/connection.?(error|refused|lost|reset)|fetch failed|socket hang up|other side closed|network.?error|ECONNRESET|websocket.?(closed|error)|upstream.?connect|reset before headers|socket connection was closed|http2 request did not get a response/i.test(text)) {
    return "network_reset";
  }
  return "unknown";
}

/** The retry policy: transient classes only. A cut stream is retried only when it cost nothing. */
export function isRetryableProviderError(errorClass: ProviderErrorClass, zeroUsage: boolean): boolean {
  switch (errorClass) {
    case "network_reset":
    case "network_timeout":
    case "rate_limit":
    case "provider_5xx":
      return true;
    case "stream_interrupted":
      return zeroUsage;
    default:
      return false;
  }
}

/** A provider-supplied identifier worth storing, or undefined when it does not look like one. */
export function safeIdentifier(value: unknown, knownSecrets: readonly string[] = []): string | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,96}$/.test(value)) return undefined;
  return scrubProviderText(value, knownSecrets) === value ? value : undefined;
}

export function scrubProviderText(text: string, knownSecrets: readonly string[]): string {
  return scrubSecrets(redactString(text, { knownSecrets }));
}

const SHORT_TEXT_MAX_CHARS = 200;

function messageInBody(json: string): string | undefined {
  try {
    const body = JSON.parse(json) as { message?: unknown; error?: { message?: unknown } | string };
    if (typeof body.error === "string") return body.error;
    const message = body.error?.message ?? body.message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The short text of a failure reason: the first line of Pi's error text, with a JSON response body cut
 * down to its message field, secrets removed and length capped.
 */
export function shortProviderText(message: string | undefined, knownSecrets: readonly string[]): string {
  const raw = message?.trim() ?? "";
  if (raw === "") return "the model provider returned an error";
  const brace = raw.indexOf("{");
  let text = raw.split("\n")[0]!;
  if (brace !== -1) {
    const inner = messageInBody(raw.slice(brace, raw.lastIndexOf("}") + 1));
    text = [raw.slice(0, brace).split("\n")[0]!.trim(), inner?.split("\n")[0] ?? ""].filter(Boolean).join(" ");
  }
  const clean = scrubProviderText(text.trim(), knownSecrets);
  if (clean === "") return "the model provider returned an error";
  return clean.length > SHORT_TEXT_MAX_CHARS ? `${clean.slice(0, SHORT_TEXT_MAX_CHARS)}…` : clean;
}
