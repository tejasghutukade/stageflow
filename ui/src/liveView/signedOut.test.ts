import { afterEach, describe, expect, it, vi } from "vitest";
import { sendWorkshopChatTurn, sendWorkshopChatTurnStreaming } from "../api/client";
import { acknowledgeControlToken, wasControlTokenRequired } from "../api/controlToken";
import { requestLiveViewTicket } from "./client";

afterEach(() => {
  acknowledgeControlToken();
  vi.unstubAllGlobals();
});

const turn = { sessionId: "s", message: "hi", draft: null };

describe("a live stream refused with 401", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["live view", () => requestLiveViewTicket("/api/live", "view")],
    ["Workshop chat stream", () => sendWorkshopChatTurnStreaming(turn as never)],
    ["Workshop chat turn", () => sendWorkshopChatTurn(turn as never)],
  ])("%s asks the person to sign in", async (_name, open) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await open();
    expect(wasControlTokenRequired()).toBe(true);
  });
});
