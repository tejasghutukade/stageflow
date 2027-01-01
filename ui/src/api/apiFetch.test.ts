import { afterEach, describe, expect, it, vi } from "vitest";
import {
  putWorkshopAutosave,
  rerun,
  sendWorkshopChatTurn,
  sendWorkshopChatTurnStreaming,
  startRunWithDetails,
} from "./client";
import { acknowledgeControlToken, wasControlTokenRequired } from "./controlToken";
import { postLiveViewInput, requestLiveViewTicket } from "../liveView/client";

afterEach(() => {
  acknowledgeControlToken();
  vi.unstubAllGlobals();
});

const turn = { sessionId: "s", message: "hi", draft: null };

describe("a request refused with 401", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["live view", () => requestLiveViewTicket("/api/live", "view")],
    ["Workshop chat stream", () => sendWorkshopChatTurnStreaming(turn as never)],
    ["Workshop chat turn", () => sendWorkshopChatTurn(turn as never)],
    ["Workshop autosave", () => putWorkshopAutosave({} as never)],
    ["starting a run", () => startRunWithDetails("task", "pipeline")],
  ])("%s asks the person to sign in", async (_name, open) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await open();
    expect(wasControlTokenRequired()).toBe(true);
  });
});

describe("a 401 about a repository's git credentials", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["rerun", () => rerun("r").catch((error: { code?: string }) => error.code)],
    ["starting a run", () => startRunWithDetails("task", "pipeline")],
  ])("%s does not say the person is signed out", async (_name, send) => {
    const body = JSON.stringify({ error: "Authentication failed", code: "repository_auth_failed" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 401 })));
    expect(JSON.stringify(await send())).toMatch(/repository_auth_failed|Authentication failed/);
    expect(wasControlTokenRequired()).toBe(false);
  });
});

it("an ended live view session does not say the person is signed out", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "session_required" }), { status: 401 })));
  expect(await postLiveViewInput("/api/live", [])).toBe(401);
  expect(wasControlTokenRequired()).toBe(false);
});
