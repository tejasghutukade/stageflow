import type { IncomingHttpHeaders } from "node:http";

const IDEMPOTENCY = "idempotency-key";

/** First present header wins. Empty or oversized Idempotency-Key is an error, not a fallthrough. */
const DELIVERY_HEADERS = [
  IDEMPOTENCY,
  "x-github-delivery",
  "x-gitlab-event-uuid",
  "webhook-id",
  "svix-id",
] as const;

export type WebhookDedupeKey =
  | { key: string }
  | { error: "Idempotency-Key must be 1 to 255 characters" };

function headerText(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name];
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  return value.trim();
}

/**
 * Delivery id for a webhook. With none of the known headers, the caller does not dedupe.
 * The key is never derived from the body: two real events can share a body.
 */
export function webhookDedupeKey(headers: IncomingHttpHeaders): WebhookDedupeKey | undefined {
  for (const name of DELIVERY_HEADERS) {
    const value = headerText(headers, name);
    if (value === undefined) continue;
    if (name === IDEMPOTENCY) {
      if (value.length === 0 || value.length > 255) {
        return { error: "Idempotency-Key must be 1 to 255 characters" };
      }
      return { key: value };
    }
    if (value.length === 0) continue;
    return { key: value };
  }
  return undefined;
}
