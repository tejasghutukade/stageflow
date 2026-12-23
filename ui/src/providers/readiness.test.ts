import { afterEach, describe, expect, it, vi } from "vitest";
import { setHostInfoForTests } from "../hostInfo";
import { loadProviderAuthReadiness } from "./readiness";

afterEach(() => {
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("loadProviderAuthReadiness", () => {
  it("blocks when credential source is unset", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/detect")) {
          return Response.json({
            provisional: true,
            source: "sf_owned",
          });
        }
        if (String(url) === "/api/providers") {
          return Response.json({
            authShell: "pi",
            via: "pi",
            providers: [],
          });
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    const result = await loadProviderAuthReadiness();
    expect(result.ready).toBe(false);
    expect(result.message).toMatch(/Connect providers/i);
    expect(result.message).toMatch(/Stageflow/);
    expect(result.message).not.toMatch(/Software Factory/);
    expect(result.message).not.toMatch(/software-factory/);
  });

  it("allows sf_owned once a provider is configured", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/detect")) {
          return Response.json({
            credentialSource: "sf_owned",
            provisional: false,
            source: "sf_owned",
          });
        }
        if (String(url) === "/api/providers") {
          return Response.json({
            authShell: "pi",
            via: "pi",
            providers: [
              {
                id: "openai",
                name: "OpenAI",
                supportsApiKey: true,
                supportsOauth: false,
              },
            ],
          });
        }
        if (String(url).endsWith("/auth")) {
          return Response.json({
            provider: {
              providerId: "openai",
              configured: true,
              authKind: "api_key",
            },
          });
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    await expect(loadProviderAuthReadiness()).resolves.toEqual({
      ready: true,
      credentialSource: "sf_owned",
    });
  });

  it("allows Cursor SDK when no Pi provider keys are stored", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/detect")) {
          return Response.json({
            credentialSource: "sf_owned",
            provisional: false,
            source: "sf_owned",
            cursorSdkReady: true,
            cursorApiKeyConfigured: true,
          });
        }
        if (String(url) === "/api/providers") {
          return Response.json({
            authShell: "pi",
            via: "pi",
            providers: [
              {
                id: "openai",
                name: "OpenAI",
                supportsApiKey: true,
                supportsOauth: false,
              },
            ],
          });
        }
        if (String(url).endsWith("/auth")) {
          return Response.json({
            provider: { providerId: "openai", configured: false },
          });
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    await expect(loadProviderAuthReadiness()).resolves.toEqual({
      ready: true,
      credentialSource: "sf_owned",
    });
  });

  it("blocks sf_owned with zero configured providers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/detect")) {
          return Response.json({
            credentialSource: "sf_owned",
            provisional: false,
            source: "sf_owned",
          });
        }
        if (String(url) === "/api/providers") {
          return Response.json({
            authShell: "pi",
            via: "pi",
            providers: [
              {
                id: "openai",
                name: "OpenAI",
                supportsApiKey: true,
                supportsOauth: false,
              },
            ],
          });
        }
        if (String(url).endsWith("/auth")) {
          return Response.json({
            provider: { providerId: "openai", configured: false },
          });
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    const result = await loadProviderAuthReadiness();
    expect(result.ready).toBe(false);
    expect(result.message).toMatch(/API key/i);
  });

  it("counts providers as set up by the Host when it reports provider_setup off, without asking provider routes", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    setHostInfoForTests({
      hosted: true,
      managed: true,
      publicUrl: null,
      publicChatUrl: null,
      capabilities: [{ id: "provider_setup", available: false, reason: "disabled_by_host" }],
    });
    await expect(loadProviderAuthReadiness()).resolves.toEqual({ ready: true, setByHost: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("counts providers as set up by the Host when host info is missing but detect answers capability_disabled", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url) === "/api/host-info") return Response.json({}, { status: 503 });
        if (String(url).endsWith("/detect")) {
          return Response.json(
            { error: "This Host does not offer provider_setup", code: "capability_disabled", capability: "provider_setup" },
            { status: 403 },
          );
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    await expect(loadProviderAuthReadiness()).resolves.toEqual({ ready: true, setByHost: true });
    expect(urls).toEqual(["/api/host-info", "/api/providers/detect"]);
  });

  it("still fails on any other detect refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url) === "/api/host-info") return Response.json({}, { status: 503 });
        if (String(url).endsWith("/detect")) return Response.json({ error: "boom" }, { status: 500 });
        throw new Error(`unexpected ${url}`);
      }),
    );
    await expect(loadProviderAuthReadiness()).rejects.toThrow("boom");
  });
});
