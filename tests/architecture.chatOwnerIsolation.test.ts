import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAgentAuthorChat } from "../src/agents/authorChat.js";
import { createUiEventHandler } from "../src/agents/uiEvents.js";
import { createGuideChat } from "../src/guide/chat.js";
import { createGuideThread } from "../src/guide/threadStore.js";
import { WorkshopPinCoordinator } from "../src/workshop/workshopPin.js";
import { WorkshopChatSessionRegistry } from "../src/workshop/chatTurn.js";
import { createWorkshopOperatorHost } from "../src/operatorAgent/index.js";
import { emptyDraftPackage } from "../src/operatorAgent/index.js";

describe("chat owner state isolation", () => {
  it("agent author chat instances do not share in-flight counts", async () => {
    const a = createAgentAuthorChat();
    const b = createAgentAuthorChat();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = createWorkshopOperatorHost({
      model: {
        async complete() {
          await gate;
          return { events: [{ type: "message", role: "assistant", text: "ok" }] };
        },
      },
    });
    const turn = a.runTurn({ host, projectRoot: "/tmp", message: "hello" });
    await new Promise((r) => setTimeout(r, 0));
    expect(a.turnsInFlight()).toBe(1);
    expect(b.turnsInFlight()).toBe(0);
    release();
    await turn;
    expect(a.turnsInFlight()).toBe(0);
    expect(b.turnsInFlight()).toBe(0);
  });

  it("ui event handler instances do not share dedupe cache", async () => {
    const sendA = vi.fn(async () => ({ session: { id: "s1" }, messages: [] }));
    const sendB = vi.fn(async () => ({ session: { id: "s1" }, messages: [] }));
    const base = {
      service: {
        getSession: async () => ({
          session: { agentId: "a1", revision: 1, source: "console" },
        }),
        definitionAt: async () => ({
          ui: { functions: [], present: true, persistence: "artifacts", kinds: [] },
          tools: { builtin: [], mcp: {} },
          approvals: { ask_first: [] },
        }),
      },
      loadArtifact: async () => {
        throw new Error("unused");
      },
      query: async () => ({ status: "ok" as const, data: {} }),
    };
    const handlerA = createUiEventHandler({ ...base, chat: { send: sendA } });
    const handlerB = createUiEventHandler({ ...base, chat: { send: sendB } });
    const body = {
      id: "evt-1",
      kind: "message" as const,
      key: "_ui/form/turn",
      action: "submit",
      args: { text: "hi" },
    };
    const input = {
      projectRoot: "/tmp",
      agentId: "a1",
      sessionId: "sess-a",
      body,
    };
    await handlerA(input);
    await handlerA(input);
    expect(sendA).toHaveBeenCalledTimes(1);
    await handlerB(input);
    expect(sendB).toHaveBeenCalledTimes(1);
  });

  it("guide chat instances do not share running thread state", async () => {
    const storeRoot = mkdtempSync(path.join(tmpdir(), "sf-guide-chat-"));
    const thread = await createGuideThread(storeRoot);
    let release: () => void = () => undefined;
    const session = {
      getContext: () => ({}),
      setContext: () => undefined,
      abort: async () => release(),
      send: () => new Promise<never[]>((resolve) => { release = () => resolve([]); }),
    };
    const host = { getProfile: () => ({}), openSession: () => session } as never;
    const a = createGuideChat();
    const b = createGuideChat();
    const turn = a.streamTurn({ host, threadId: thread.id, text: "hello", storeRoot });
    const first = turn.next();
    await vi.waitFor(() => expect(a.isThreadRunning(thread.id)).toBe(true));
    expect(a.turnsInFlight()).toBe(1);
    expect(b.isThreadRunning(thread.id)).toBe(false);
    expect(b.turnsInFlight()).toBe(0);
    expect(b.abortTurn(thread.id)).toBe(false);
    expect(a.isThreadRunning(thread.id)).toBe(true);
    expect(a.abortTurn(thread.id)).toBe(true);
    await first;
    await turn.return(undefined);
  });

  it("workshop pin coordinators do not share live session map", () => {
    const pinA = new WorkshopPinCoordinator();
    const pinB = new WorkshopPinCoordinator();
    pinA.registerLiveWorkshopSession("sess", {
      storeRoot: "/tmp",
      registry: {
        get: () => undefined,
        getPinnedBuildId: () => null,
        setPinnedBuildId: () => undefined,
        getLiveTurn: () => undefined,
      },
    });
    expect(
      pinA.resolveLiveWorkshopBinding({
        draft: emptyDraftPackage(),
        chatSessionId: "sess",
      }),
    ).not.toBeNull();
    expect(
      pinB.resolveLiveWorkshopBinding({
        draft: emptyDraftPackage(),
        chatSessionId: "sess",
      }),
    ).toBeNull();
  });

  it("workshop chat registries do not share turn-in-flight sets", () => {
    const pinA = new WorkshopPinCoordinator();
    const pinB = new WorkshopPinCoordinator();
    const hostA = createWorkshopOperatorHost({ workshopPin: pinA });
    const hostB = createWorkshopOperatorHost({ workshopPin: pinB });
    const regA = new WorkshopChatSessionRegistry(hostA, pinA);
    const regB = new WorkshopChatSessionRegistry(hostB, pinB);
    regA.beginTurn("s1");
    expect(regA.turnsInFlightCount()).toBe(1);
    expect(regB.turnsInFlightCount()).toBe(0);
    regA.endTurn("s1");
  });
});