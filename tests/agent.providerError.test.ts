import { describe, expect, it } from "vitest";
import { classifyProviderError, isRetryableProviderError, safeIdentifier, shortProviderText } from "../src/agent/providerError.js";
import { providerErrorReason } from "../src/agent/piAdapter.js";
import { modelRemap } from "../src/agent/sessionStep.js";
import { PROVIDER_ERROR_CLASSES } from "../src/types/providerError.js";

describe("classifyProviderError", () => {
  it.each([
    [{ status: 401 }, "auth"],
    [{ status: 403 }, "auth"],
    [{ status: 402 }, "quota_or_budget"],
    [{ status: 404 }, "model_not_found"],
    [{ status: 429 }, "rate_limit"],
    [{ status: 429, code: "insufficient_quota" }, "quota_or_budget"],
    [{ status: 400, message: "400 request timeout" }, "bad_request"],
    [{ status: 503 }, "provider_5xx"],
    [{ causeCodes: ["ECONNRESET"] }, "network_reset"],
    [{ causeCodes: ["UND_ERR_CONNECT_TIMEOUT"] }, "network_timeout"],
    [{ causeCodes: ["ENOTFOUND"] }, "dns"],
    [{ causeCodes: ["CERT_HAS_EXPIRED"] }, "tls"],
    [{ causeCodes: ["ECONNRESET"], streamed: true }, "stream_interrupted"],
    [{ message: "Connection error." }, "network_reset"],
    [{ message: "Request timed out." }, "network_timeout"],
    [{ message: "Stream ended without finish_reason" }, "stream_interrupted"],
    [{ message: "Overloaded" }, "provider_5xx"],
    [{ message: "WebSocket closed 1006" }, "network_reset"],
    [{ message: "WebSocket error" }, "network_reset"],
    [{ message: "upstream connect error or disconnect/reset before headers" }, "network_reset"],
    [{ message: "reset before headers" }, "network_reset"],
    [{ message: "The socket connection was closed unexpectedly" }, "network_reset"],
    [{ message: "HTTP2 request did not get a response" }, "network_reset"],
    [{ message: "ResourceExhausted: too many" }, "rate_limit"],
    [{ message: "An error occurred while processing your request. You can retry your request." }, "provider_5xx"],
    [{ message: "Please try your request again." }, "provider_5xx"],
    [{ message: '{"error":{"code":503,"message":"busy","status":"UNAVAILABLE"}}' }, "provider_5xx"],
    [{ message: 'got status: UNAVAILABLE. {"error":{"code":503,"message":"busy"}}' }, "provider_5xx"],
    [{ message: "Cursor SDK runs require a Cursor SDK API key." }, "unknown"],
  ])("classifies %j as %s", (signals, expected) => {
    expect(classifyProviderError(signals)).toBe(expected);
  });

  it("retries only the transient classes, and a cut stream only when it cost nothing", () => {
    expect(PROVIDER_ERROR_CLASSES.filter((c) => isRetryableProviderError(c, true))).toEqual([
      "network_reset",
      "network_timeout",
      "rate_limit",
      "provider_5xx",
      "stream_interrupted",
    ]);
    expect(isRetryableProviderError("stream_interrupted", false)).toBe(false);
  });
});

describe("shortProviderText", () => {
  it("keeps only the message of a JSON body, drops later lines and redacts the key that was sent", () => {
    const key = "opaque-credential-value-123";
    const text = shortProviderText(
      `401 {"error":{"message":"bad key ${key}","metadata":{"prompt":"private prompt"}}}\nraw private body`,
      [key],
    );
    expect(text).toContain("401 bad key");
    expect(text).not.toContain(key);
    expect(text).not.toContain("private");
  });

  it("redacts a Google API key that was not known to have been sent", () => {
    const key = `AIza${"x1-_".repeat(9)}`.slice(0, 39);
    expect(shortProviderText(`API key ${key} expired`, [])).not.toContain(key);
  });

  it("caps the text and names an empty error", () => {
    expect(shortProviderText("x".repeat(1000), []).length).toBeLessThan(220);
    expect(shortProviderText(undefined, [])).toBe("the model provider returned an error");
  });

  it("stores only identifiers that look like one", () => {
    expect(safeIdentifier("rate_limit_exceeded")).toBe("rate_limit_exceeded");
    expect(safeIdentifier("a sentence about the request")).toBeUndefined();
    expect(safeIdentifier("sk-proj-abcdefghijklmnopqrstuvwx")).toBeUndefined();
  });
});

describe("model remap", () => {
  const resolved = { provider: "openrouter", id: "tencent/hy4-preview" };

  it("is a different model id, not a provider prefix or a thinking level", () => {
    expect(modelRemap("openrouter/tencent/hy4", resolved)).toEqual({
      authored: "openrouter/tencent/hy4",
      resolved: "tencent/hy4-preview",
    });
    expect(modelRemap("openrouter/tencent/hy4-preview", resolved)).toBeUndefined();
    expect(modelRemap("tencent/hy4-preview:high", resolved, "high")).toBeUndefined();
  });

  it("names both ids when the remapped model is not found", () => {
    const failure = {
      detail: { class: "model_not_found" as const, status: 404, provider: "openrouter", model: resolved.id, zero_usage: true },
      text: "404 No endpoints found",
    };
    expect(providerErrorReason(failure, modelRemap("openrouter/tencent/hy4", resolved))).toBe(
      "provider error: model_not_found: openrouter/tencent/hy4 resolved to tencent/hy4-preview, which returned 404. 404 No endpoints found",
    );
    expect(providerErrorReason(failure)).toBe("provider error: model_not_found: 404 No endpoints found");
  });
});
