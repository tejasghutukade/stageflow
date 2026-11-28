export type RelayAllowlist = Array<{
  name: string;
  properties: Array<{ name: string; type: string; optional: boolean; values?: string[] }>;
}>;

export type RelayEvent = {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, string | number | boolean | null>;
};

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_BATCH_EVENTS = 100;
const MAX_CLOCK_SKEW_MS = 7 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SINK_FLAGS = new Set(["$ip", "$process_person_profile"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function allowedValue(type: string, values: string[] | undefined, value: unknown): boolean {
  if (type === "number") {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  }
  if (type === "boolean") return typeof value === "boolean";
  return typeof value === "string" && values !== undefined && values.includes(value);
}

function timestampOrNow(value: unknown, now: number): string {
  if (typeof value === "string") {
    const at = Date.parse(value);
    if (Number.isFinite(at) && Math.abs(at - now) <= MAX_CLOCK_SKEW_MS) return new Date(at).toISOString();
  }
  return new Date(now).toISOString();
}

function sanitizeEvent(raw: unknown, allowlist: RelayAllowlist, now: number): RelayEvent | null {
  if (!isRecord(raw) || typeof raw.event !== "string") return null;
  const spec = allowlist.find((entry) => entry.name === raw.event);
  if (!spec) return null;
  if (typeof raw.distinct_id !== "string" || !UUID.test(raw.distinct_id)) return null;
  const incoming = raw.properties === undefined ? {} : raw.properties;
  if (!isRecord(incoming)) return null;
  const known = new Set(spec.properties.map((property) => property.name));
  for (const key of Object.keys(incoming)) {
    if (!known.has(key) && !SINK_FLAGS.has(key)) return null;
  }
  const properties: RelayEvent["properties"] = {};
  for (const property of spec.properties) {
    if (!Object.prototype.hasOwnProperty.call(incoming, property.name)) {
      if (property.optional) continue;
      return null;
    }
    const value = incoming[property.name];
    if (!allowedValue(property.type, property.values, value)) return null;
    properties[property.name] = value as string | number | boolean;
  }
  properties.$ip = null;
  properties.$process_person_profile = false;
  return {
    event: spec.name,
    distinct_id: raw.distinct_id.toLowerCase(),
    timestamp: timestampOrNow(raw.timestamp, now),
    properties,
  };
}

/** Keeps only registry events; drops anything else. Returns null when the body is not a batch. */
export function sanitizeBatch(body: unknown, allowlist: RelayAllowlist, now: number): RelayEvent[] | null {
  if (!isRecord(body) || !Array.isArray(body.batch) || body.batch.length > MAX_BATCH_EVENTS) return null;
  const events: RelayEvent[] = [];
  for (const raw of body.batch) {
    const event = sanitizeEvent(raw, allowlist, now);
    if (event) events.push(event);
  }
  return events;
}
