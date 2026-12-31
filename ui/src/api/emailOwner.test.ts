import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchEmailTriggers } from "./client";

afterEach(() => { vi.unstubAllGlobals(); });

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })));

describe("email triggers for an owner other than the Host owner", () => {
  it("are none, without an error", async () => {
    answer(403, { error: "Only the Host's owner can use this Host's email accounts.", code: "host_owner_only" });
    await expect(fetchEmailTriggers()).resolves.toEqual({ triggers: [] });
  });

  it("still fail for any other refusal", async () => {
    answer(403, { error: "off", code: "capability_disabled" });
    await expect(fetchEmailTriggers()).rejects.toThrow("off");
  });
});
