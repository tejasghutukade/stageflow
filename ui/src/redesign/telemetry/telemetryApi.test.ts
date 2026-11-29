import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TELEMETRY_PROMPT_VERSION,
  putTelemetryConsent,
  getTelemetryConsent,
  resetTelemetryInstallId,
  TelemetryApiError,
} from "./telemetryApi";

afterEach(() => vi.unstubAllGlobals());

const consent = {
  enabled: false,
  storedEnabled: false,
  locked: null,
  forcedOn: false,
  installId: "00000000-0000-4000-8000-000000000004",
  promptedVersion: null,
  decidedAt: null,
  recent: [],
  registry: [],
};

describe("telemetryApi", () => {
  it("GET /api/telemetry", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => consent,
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(getTelemetryConsent()).resolves.toEqual(consent);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/telemetry");
  });

  it("Share sends the correct PUT body", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ...consent,
        enabled: true,
        storedEnabled: true,
        decidedAt: "2026-01-02T00:00:00.000Z",
        promptedVersion: TELEMETRY_PROMPT_VERSION,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    await putTelemetryConsent({ enabled: true, promptedVersion: TELEMETRY_PROMPT_VERSION });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({
      enabled: true,
      promptedVersion: TELEMETRY_PROMPT_VERSION,
    });
  });

  it("No thanks sends enabled false with promptedVersion", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ...consent,
        decidedAt: "2026-01-02T00:00:00.000Z",
        promptedVersion: TELEMETRY_PROMPT_VERSION,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    await putTelemetryConsent({ enabled: false, promptedVersion: TELEMETRY_PROMPT_VERSION });
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({
      enabled: false,
      promptedVersion: TELEMETRY_PROMPT_VERSION,
    });
  });

  it("POST /api/telemetry/reset-id", async () => {
    const next = { ...consent, installId: "00000000-0000-4000-8000-000000000099" };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => next,
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(resetTelemetryInstallId()).resolves.toEqual(next);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/telemetry/reset-id");
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe("POST");
  });

  it("throws TelemetryApiError on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ code: "TELEMETRY_STORAGE_FAILED", error: "disk full" }),
      }),
    );
    await expect(
      putTelemetryConsent({ enabled: true, promptedVersion: TELEMETRY_PROMPT_VERSION }),
    ).rejects.toBeInstanceOf(TelemetryApiError);
  });
});
