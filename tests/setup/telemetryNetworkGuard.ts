import http from "node:http";
import https from "node:https";
import { Writable } from "node:stream";
import { afterEach, expect } from "vitest";

const BLOCKED = ["posthog.com", "stage-flow.dev"];

function isBlocked(host: string | undefined): boolean {
  if (typeof host !== "string") return false;
  const normalized = host.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  return BLOCKED.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

function hostOf(input: unknown): string | undefined {
  if (typeof input === "string") {
    try {
      return new URL(input).hostname;
    } catch {
      return undefined;
    }
  }
  if (input instanceof URL) return input.hostname;
  if (input && typeof input === "object") {
    const record = input as { hostname?: string; host?: string; url?: string };
    if (typeof record.hostname === "string") return record.hostname;
    if (typeof record.host === "string") return record.host.replace(/:\d+$/, "");
    if (typeof record.url === "string") return hostOf(record.url);
  }
  return undefined;
}

const attempts: string[] = [];
(globalThis as { __takeBlockedTelemetryAttempts?: () => string[] }).__takeBlockedTelemetryAttempts = () =>
  attempts.splice(0, attempts.length);

function blockedError(host: string): Error {
  attempts.push(host);
  const err = new Error(`Stageflow blocked network access to ${host}`);
  (err as NodeJS.ErrnoException).code = "ECONNREFUSED";
  return err;
}

function failedRequest(host: string): http.ClientRequest {
  const req = new Writable({ write(_chunk, _encoding, cb) { cb(); } }) as http.ClientRequest;
  for (const name of ["setHeader", "setTimeout", "setNoDelay", "setSocketKeepAlive", "flushHeaders", "abort"]) {
    (req as Record<string, () => http.ClientRequest>)[name] = () => req;
  }
  process.nextTick(() => req.emit("error", blockedError(host)));
  return req;
}

function wrapRequest(original: typeof http.request): typeof http.request {
  return function (this: unknown, ...args: Parameters<typeof http.request>) {
    const host = hostOf(args[0]);
    if (isBlocked(host)) return failedRequest(host ?? "posthog.com");
    return original.apply(this, args);
  } as typeof http.request;
}

for (const mod of [http, https]) {
  mod.request = wrapRequest(mod.request);
  mod.get = wrapRequest(mod.get as typeof http.request) as typeof http.get;
}

if (typeof globalThis.fetch === "function") {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    const host = hostOf(input);
    if (isBlocked(host)) return Promise.reject(blockedError(host ?? "posthog.com"));
    return originalFetch.call(this, input, init);
  };
}

afterEach(() => {
  const seen = attempts.splice(0, attempts.length);
  expect(seen, "a test tried to reach the real telemetry host").toEqual([]);
});
