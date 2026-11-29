import { describe, expect, it } from "vitest";
import { dockerImageTagPublished } from "../src/update/dockerRegistry.js";

describe("dockerImageTagPublished", () => {
  it("returns true when token and manifest succeed", async () => {
    const calls: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.includes("/token?")) {
        return new Response(JSON.stringify({ token: "abc" }), { status: 200 });
      }
      if (url.includes("/manifests/0.71.0")) {
        return new Response("{}", { status: 200 });
      }
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    await expect(dockerImageTagPublished({ fetch }, "0.71.0")).resolves.toBe(true);
    expect(calls.some((u) => u.includes("ghcr.io/token"))).toBe(true);
    expect(calls.some((u) => u.includes("/manifests/0.71.0"))).toBe(true);
  });

  it("returns false when manifest is missing", async () => {
    const fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/token?")) {
        return new Response(JSON.stringify({ token: "abc" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    await expect(dockerImageTagPublished({ fetch }, "9.9.9")).resolves.toBe(false);
  });
});