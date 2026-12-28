import { describe, expect, it } from "vitest";
import {
  capOpenRouterOutput,
  DEFAULT_OPENROUTER_MAX_TOKENS,
  parseOpenRouterMaxTokens,
} from "../src/agent/openRouterOutputCap.js";

describe("OpenRouter output cap", () => {
  it("caps an OpenRouter model whose catalog limit is above the default", () => {
    const model = { provider: "openrouter", id: "z-ai/glm-5.3-flash", maxTokens: 943_717 };
    expect(capOpenRouterOutput(model, DEFAULT_OPENROUTER_MAX_TOKENS).maxTokens).toBe(32_768);
  });

  it("keeps a lower catalog or models.json limit", () => {
    const model = { provider: "openrouter", id: "z-ai/glm-5.3-flash", maxTokens: 8_192 };
    expect(capOpenRouterOutput(model, DEFAULT_OPENROUTER_MAX_TOKENS)).toBe(model);
  });

  it("caps a custom provider whose baseUrl is OpenRouter", () => {
    const model = { provider: "custom", baseUrl: "https://openrouter.ai/api/v1", maxTokens: 943_717 };
    expect(capOpenRouterOutput(model, DEFAULT_OPENROUTER_MAX_TOKENS).maxTokens).toBe(32_768);
  });

  it("leaves other providers unchanged", () => {
    const model = { provider: "anthropic", id: "claude-sonnet-5-5", maxTokens: 943_717 };
    expect(capOpenRouterOutput(model, DEFAULT_OPENROUTER_MAX_TOKENS)).toBe(model);
  });

  it("leaves the catalog limit when the cap is 0", () => {
    const model = { provider: "openrouter", id: "z-ai/glm-5.3-flash", maxTokens: 943_717 };
    expect(capOpenRouterOutput(model, 0)).toBe(model);
  });

  it("parses the env cap, including 0, and rejects invalid values", () => {
    expect(parseOpenRouterMaxTokens(undefined)).toBe(32_768);
    expect(parseOpenRouterMaxTokens("0")).toBe(0);
    expect(parseOpenRouterMaxTokens("65536")).toBe(65_536);
    expect(() => parseOpenRouterMaxTokens("banana")).toThrow(/STAGEFLOW_OPENROUTER_MAX_TOKENS/);
    expect(() => parseOpenRouterMaxTokens("-1")).toThrow(/STAGEFLOW_OPENROUTER_MAX_TOKENS/);
    expect(() => parseOpenRouterMaxTokens("1.5")).toThrow(/STAGEFLOW_OPENROUTER_MAX_TOKENS/);
  });
});
