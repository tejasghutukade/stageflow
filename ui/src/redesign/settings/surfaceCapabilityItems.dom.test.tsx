// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TriggerListItem } from "../../api";
import { createRunCatalog } from "../../catalog/runCatalog";
import { RunCatalogProvider } from "../../catalog/useRunCatalog";
import { pageOff, setHostInfoForTests, type HostCapabilityId } from "../../hostInfo";
import { AgentDefinitionForm } from "../agents/config/AgentDefinitionForm";
import { defaultDefinition } from "../agents/model/definition";
import { offeredFields } from "../connections/connectionsModel";
import { AgentSessionEvalBanner } from "../evals/AgentSessionEvalBanner";
import { StageRunEvalBanner } from "../evals/StageRunEvalBanner";
import { buildPaletteIndex } from "../palette/buildPaletteIndex";
import { AppRail } from "../shell/AppRail";
import { adapterStatusLabel } from "../triggers/triggerAdapterLabel";
import { triggerFireState, triggerNextCell, triggerSummaryLine } from "../triggers/triggerListModel";
import { NewTriggerModal } from "../triggers/NewTriggerModal";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let urls: string[] = [];

beforeEach(() => {
  urls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("{}", { status: 503 });
    }),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  document.body.innerHTML = "";
  root = null;
  container = null;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

function info(...ids: HostCapabilityId[]) {
  return {
    hosted: false,
    managed: false,
    publicUrl: null,
    publicChatUrl: null,
    capabilities: ids.map((id) => ({ id, available: false, reason: "disabled_by_host" as const })),
  };
}

const off = (...ids: HostCapabilityId[]) => setHostInfoForTests(info(...ids));

async function render(element: ReactElement): Promise<HTMLDivElement> {
  const catalog = createRunCatalog({
    source: { readListing: async () => ({ runs: [] }), readCapacity: async () => { throw new Error("down"); } },
    intervalMs: 60_000,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(RunCatalogProvider, { catalog, children: element })));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  return container;
}

const ALL: HostCapabilityId[] = ["channel_connections", "evals", "consumer_identity", "a2a", "public_inbound", "github_polling", "inbound_email"];

describe("surface capabilities in the console", () => {
  const rail = () => createElement(AppRail, { activeId: "inbox", onNavigate: () => undefined, workspaceName: "w" });

  it("shows every rail item with nothing disabled", async () => {
    off();
    const view = await render(rail());
    for (const label of ["Evals", "Connections", "Identity", "A2A"]) expect(view.textContent).toContain(label);
  });

  it("drops the rail items and pages of switched-off capabilities", async () => {
    off(...ALL);
    const view = await render(rail());
    for (const label of ["Evals", "Connections", "Identity", "A2A"]) expect(view.textContent).not.toContain(label);
    expect(view.textContent).toContain("Triggers");
    for (const [page, id] of [["connection", "channel_connections"], ["identity", "consumer_identity"], ["a2a", "a2a"], ["evalRun", "evals"], ["datasets", "evals"]] as const) {
      expect(pageOff(info(id), page), page).toBe(id);
      expect(pageOff(info(), page), page).toBeUndefined();
    }
  });

  it("drops the eval entries from the command palette", () => {
    const labels = (hidden?: (id: string) => boolean) =>
      buildPaletteIndex({
        snapshot: { runs: [], health: null } as never,
        tasks: [],
        pipelines: [],
        query: "eval",
        ctx: { onStartRun: () => undefined, onNavigate: () => undefined },
        ...(hidden ? { hiddenNav: hidden } : {}),
      }).map((item) => item.id);
    expect(labels()).toEqual(expect.arrayContaining(["nav-evals", "nav-evals-new"]));
    expect(labels((id) => pageOff(info("evals"), id) !== undefined)).toEqual([]);
  });

  it("drops the agent form's web chat and channel, and keeps the schedule", async () => {
    const form = () => createElement(AgentDefinitionForm, { mode: "edit", definition: defaultDefinition(), onChange: () => undefined, issues: [], warnings: [], options: {} });
    off();
    let view = await render(form());
    expect(view.textContent).toContain("Public chat page");
    expect(view.querySelector('[data-testid="agent-channel"]')).not.toBeNull();
    await act(async () => off("public_inbound", "channel_connections"));
    view = container!;
    expect(view.textContent).not.toContain("Public chat page");
    expect(view.querySelector('[data-testid="agent-channel"]')).toBeNull();
    expect(view.textContent).toContain("Schedule");
  });

  it("drops the agent form's groundedness eval and keeps block patterns with evals off", async () => {
    const form = () => createElement(AgentDefinitionForm, { mode: "edit", definition: defaultDefinition(), onChange: () => undefined, issues: [], warnings: [], options: {} });
    off();
    const view = await render(form());
    expect(view.textContent).toContain("Groundedness eval");
    expect(view.textContent).toContain("Guardrails and evals");
    await act(async () => off("evals"));
    expect(view.textContent).not.toContain("Groundedness eval");
    expect(view.textContent).not.toContain("Guardrails and evals");
    expect(view.textContent).toContain("Block replies that match");
  });

  it("asks for no eval runs with evals off", async () => {
    off("evals");
    await render(createElement("div", null, createElement(StageRunEvalBanner, { runId: "r" }), createElement(AgentSessionEvalBanner, { sessionId: "s", source: "eval" })));
    expect(urls.filter((url) => url.includes("/api/eval"))).toEqual([]);
  });

  it.each([
    [[] as HostCapabilityId[], ["GitHub pull request", "Signed webhook", "Email"]],
    [["github_polling"] as HostCapabilityId[], ["Signed webhook", "Email"]],
    [["public_inbound", "inbound_email"] as HostCapabilityId[], ["GitHub pull request"]],
  ])("offers the event sources left with %j off", async (ids, expected) => {
    off(...ids);
    await render(createElement(NewTriggerModal, { open: true, onClose: () => undefined, onCreated: () => undefined, initial: { id: "t", pipeline: "p", kind: "event", enabled: true } }));
    const tiles = [...document.querySelectorAll('[aria-label="Event source"] [role="radio"]')].map((el) => el.textContent ?? "");
    expect(tiles).toHaveLength(expected.length);
    expected.forEach((title, i) => expect(tiles[i]).toContain(title));
    expect(document.querySelector('[aria-label="Event source"] [aria-checked="true"]')).not.toBeNull();
  });

  it("offers no Event kind with every source off", async () => {
    off("github_polling", "public_inbound", "inbound_email");
    await render(createElement(NewTriggerModal, { open: true, onClose: () => undefined, onCreated: () => undefined }));
    const kinds = [...document.querySelectorAll('[aria-label="When"] [role="radio"]')].map((el) => el.textContent);
    expect(kinds.join()).not.toContain("Event");
    expect(kinds).toHaveLength(2);
  });

  it("lists an inactive trigger as inactive and does not offer to fire it", () => {
    const trigger = {
      id: "hook", pipeline: "p", task: "t", kind: "event", enabled: true, event: { source: "webhook" },
      adapter_status: { adapter: "event", state: "inactive", detail: "This Host does not offer public_inbound" },
    } as unknown as TriggerListItem;
    expect(triggerSummaryLine(trigger)).toMatchObject({ text: "This Host does not offer public_inbound", warning: true });
    expect(triggerNextCell(trigger, new Date()).label).toBe("inactive");
    expect(triggerFireState(trigger).enabled).toBe(false);
    expect(adapterStatusLabel(trigger, trigger.adapter_status)).toBe("Inactive");
  });

  it("public_inbound: a connection form drops the webhook secret", () => {
    const fields = [{ key: "botToken" }, { key: "inboundSecret" }];
    expect(offeredFields(fields, true)).toEqual(fields);
    expect(offeredFields(fields, false)).toEqual([{ key: "botToken" }]);
  });
});
