// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setHostInfoForTests } from "../../../hostInfo";
import { newAgentDefinition } from "../model/definition";
import { AgentCreatePage } from "./AgentCreatePage";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
  root = null;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

/** Resumes an author draft that has web chat on, saves it, and returns the definition the page posted. */
async function saveDraft(publicInboundOff: boolean) {
  let posted: { web_chat: { enabled: boolean } } | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (path === "/api/agent-author/sessions/s1") {
        return json({ id: "s1", draft: { ...newAgentDefinition(), id: "a", name: "A", instructions: "Help." }, transcript: [] });
      }
      if (path === "/api/agents/validate") return json({ definition: null, issues: [], warnings: [], yaml: "" });
      if (path === "/api/agents" && init?.method === "POST") {
        posted = (JSON.parse(String(init.body)) as { definition: typeof posted }).definition;
        return json({ agent: { id: "a" } }, 201);
      }
      return json({}, 503);
    }),
  );
  setHostInfoForTests({
    hosted: false,
    managed: false,
    publicUrl: null,
    publicChatUrl: null,
    capabilities: publicInboundOff ? [{ id: "public_inbound", available: false, reason: "disabled_by_host" }] : [],
  });
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(createElement(AgentCreatePage, { authorSessionId: "s1" })));
  const save = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save agent")!;
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(container.textContent).toContain("Ready to save");
  });
  await act(async () => save().click());
  return posted;
}

describe("agent create page web chat", () => {
  it("posts web chat off on a Host that turns public_inbound off", async () => {
    expect((await saveDraft(true))?.web_chat.enabled).toBe(false);
  });

  it("keeps web chat on when the Host offers it", async () => {
    expect((await saveDraft(false))?.web_chat.enabled).toBe(true);
  });
});
