// @vitest-environment happy-dom
import { act, createElement, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunCatalog } from "../../catalog/runCatalog";
import { RunCatalogProvider } from "../../catalog/useRunCatalog";
import { ModelPicker } from "../../components/ModelPicker";
import { setHostInfoForTests, type HostCapabilityId } from "../../hostInfo";
import { LiveView } from "../../liveView/LiveView";
import { SettingsPage } from "../../pages/SettingsPage";
import { AgentDefinitionForm } from "../agents/config/AgentDefinitionForm";
import { defaultDefinition } from "../agents/model/definition";
import { CatalogHeaderBar } from "../catalog/CatalogHeaderBar";
import { BrowserLoginsSection } from "../connections/BrowserLoginsSection";
import { HealthCard } from "../overview/OverviewCards";
import { TelemetryConsentPrompt } from "../telemetry/TelemetryConsentPrompt";
import { useUpdateStatus } from "../update/useUpdateStatus";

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

function off(...ids: HostCapabilityId[]): void {
  setHostInfoForTests({
    hosted: false,
    managed: false,
    publicUrl: null,
    publicChatUrl: null,
    capabilities: ids.map((id) => ({ id, available: false, reason: "disabled_by_host" as const })),
  });
}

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

const SECTIONS = ["general", "providers", "concurrency", "updates", "privacy"] as const;

async function settings(...ids: HostCapabilityId[]) {
  off(...ids);
  const view = await render(createElement(SettingsPage, { notifyPreference: "off", onNotifyChange: () => undefined }));
  const nav = [...view.querySelectorAll('nav[aria-label="Settings sections"] button')].map((b) => b.textContent);
  const sections = SECTIONS.filter((id) => view.querySelector(`#sf-settings-${id}`) !== null);
  return { view, nav, sections };
}

describe("Settings follows the Host's capabilities", () => {
  it("shows every section with nothing disabled", async () => {
    const { nav, sections, view } = await settings();
    expect(sections).toEqual(SECTIONS);
    expect(nav).toHaveLength(8);
    expect(view.textContent).toContain("~/.stageflow/config.yaml");
    expect(view.textContent).toContain("Disk breakdown unavailable.");
  });

  it("host_settings drops General and Concurrency", async () => {
    const { nav, sections } = await settings("host_settings");
    expect(sections).toEqual(["providers", "updates", "privacy"]);
    expect(nav).not.toContain("General");
    expect(nav).not.toContain("Concurrency");
  });

  it("host_maintenance drops Updates, disk figures and the config path", async () => {
    const { nav, sections, view } = await settings("host_maintenance");
    expect(sections).toEqual(["general", "providers", "privacy"]);
    expect(nav).not.toContain("Updates");
    expect(view.textContent).not.toContain("config.yaml");
    expect(view.textContent).not.toContain("Disk breakdown");
    expect(urls.filter((u) => u.includes("/api/update"))).toEqual([]);
  });

  it("usage_data drops the Privacy section", async () => {
    const { nav, sections } = await settings("usage_data");
    expect(sections).not.toContain("privacy");
    expect(nav).not.toContain("Privacy & telemetry");
    expect(urls.filter((u) => u.includes("/api/telemetry"))).toEqual([]);
  });

  it("provider_setup drops the Providers entry", async () => {
    const { nav, sections } = await settings("provider_setup");
    expect(sections).not.toContain("providers");
    expect(nav.join()).not.toContain("Providers");
  });
});

describe("console items follow the Host's capabilities", () => {
  it("usage_data: no consent question and no telemetry call", async () => {
    off("usage_data");
    await render(createElement(TelemetryConsentPrompt));
    expect(urls.filter((u) => u.includes("/api/telemetry"))).toEqual([]);
  });

  it("host_maintenance: the update status is not asked for", async () => {
    off("host_maintenance");
    function Probe() {
      useUpdateStatus();
      return null;
    }
    await render(createElement(Probe));
    expect(urls.filter((u) => u.includes("/api/update"))).toEqual([]);
  });

  it("skill_install: no Install skill button", async () => {
    const header = () =>
      createElement(CatalogHeaderBar, {
        active: "skills",
        stageCount: 0,
        skillCount: 0,
        query: "",
        onQueryChange: () => undefined,
        searchRef: createRef<HTMLInputElement>(),
        onInstallSkill: () => undefined,
      });
    off();
    expect((await render(header())).textContent).toContain("Install skill");
    await act(async () => off("skill_install"));
    expect(container!.textContent).not.toContain("Install skill");
  });

  it("host_settings and host_maintenance: no slot counts", async () => {
    off();
    const card = () => createElement(HealthCard, { health: null, heldCount: 0, rows: [] });
    expect((await render(card())).textContent).toContain("Agent slots");
    for (const id of ["host_settings", "host_maintenance"] as const) {
      await act(async () => off(id));
      expect(container!.textContent, id).not.toContain("Agent slots");
    }
  });

  it("provider_setup: the model picker offers no provider setup", async () => {
    off("provider_setup");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ providers: [], default: null })));
    const view = await render(createElement(ModelPicker, { value: null, onChange: () => undefined, ariaLabel: "Model" }));
    await act(async () => view.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!.click());
    expect(document.body.textContent).toContain("No connected providers.");
    expect(document.body.textContent).not.toContain("Connect one in Providers");
  });

  it("browser_sessions: no logins section, Browser toggle or live view", async () => {
    const items = () =>
      createElement(
        "div",
        null,
        createElement(BrowserLoginsSection),
        createElement(AgentDefinitionForm, {
          mode: "create",
          definition: defaultDefinition(),
          onChange: () => undefined,
          issues: [],
          warnings: [],
          options: {},
        }),
        createElement(LiveView, { handoffUrl: "/api/runs/r/stages/s/live-view", mode: "view" }),
      );
    off("browser_sessions");
    const view = await render(items());
    expect(view.querySelector('[aria-label="Browser"]')).toBeNull();
    expect(view.textContent).not.toContain("Browser");
    expect(view.querySelector("canvas")).toBeNull();
    expect(urls.filter((u) => u.includes("/api/browser") || u.includes("live-view"))).toEqual([]);
  });
});
