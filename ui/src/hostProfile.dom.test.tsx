// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { createRunCatalog } from "./catalog/runCatalog";
import { RunCatalogProvider } from "./catalog/useRunCatalog";
import { setHostInfoForTests, type HostInfo, type HostProfile } from "./hostInfo";
import { mcpEndpointUrl } from "./mcpConnect";
import { SettingsPage } from "./pages/SettingsPage";
import { hiddenSettingsSections } from "./redesign/settings/SettingsNav";
import { AppRail } from "./redesign/shell/AppRail";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const BASE: HostInfo = { hosted: false, managed: false, publicUrl: null, publicChatUrl: null, capabilities: [] };

async function render(element: ReactElement, info: Partial<HostInfo>): Promise<HTMLElement> {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  setHostInfoForTests({ ...BASE, ...info });
  const catalog = createRunCatalog({
    source: { readListing: async () => ({ runs: [] }), readCapacity: async () => { throw new Error("down"); } },
    intervalMs: 60_000,
  });
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(createElement(RunCatalogProvider, { catalog, children: element })));
  return container;
}

const rail = createElement(AppRail, { activeId: "inbox", onNavigate: () => undefined, workspaceName: "Acme research" });
const settings = createElement(SettingsPage, { notifyPreference: "off", onNotifyChange: () => undefined });
const menuButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button[aria-label="Help and account"]');
const guide = (container: HTMLElement) => container.querySelector('a[href="#/guide"]');
const notifications = (container: HTMLElement) => container.querySelector('button[role="switch"]')!;

describe("Help and account menu", () => {
  it("has one item, with Core's label, per link given", async () => {
    const profile: HostProfile = { links: { help: "https://example.com/help", signOut: "https://example.com/out" } };
    const container = await render(rail, { profile });
    expect(container.textContent).toContain("Acme research");
    expect(container.textContent).not.toContain("Sign out");
    await act(async () => menuButton(container)!.click());
    const items = [...container.querySelectorAll("ul a")].map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target")]);
    expect(items).toEqual([
      ["Help", "https://example.com/help", "_blank"],
      ["Sign out", "https://example.com/out", null],
    ]);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(container.querySelector("ul")).toBeNull();
  });

  it.each([undefined, {}])("is not there without links (profile %j)", async (profile) => {
    const container = await render(rail, profile ? { profile } : {});
    expect(menuButton(container)).toBeNull();
    expect(guide(container)).not.toBeNull();
  });
});

describe("the workspace name", () => {
  it("is the profile's in the console's rail header and command palette", async () => {
    window.location.hash = "#/inbox";
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    setHostInfoForTests({ ...BASE, profile: { workspaceName: "Acme research" } });
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root?.render(createElement(App)));
    expect(container.querySelector("nav")?.textContent).toContain("Acme research");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Acme research");
  });
});

describe("scope on a Host with a profile", () => {
  it("shows Guide from drive up", async () => {
    const container = await render(rail, { profile: {}, access: { scope: "drive" } });
    expect(guide(container)).not.toBeNull();
  });

  it("leaves Guide out for a read caller", async () => {
    const container = await render(rail, { profile: {}, access: { scope: "read" } });
    expect(guide(container)).toBeNull();
  });

  it("keeps a read caller's rail as it was without a profile", async () => {
    const container = await render(rail, { access: { scope: "read" } });
    expect(guide(container)).not.toBeNull();
  });

  it("opens Notifications to a read caller and keeps only the token field of the MCP section", async () => {
    const container = await render(settings, { profile: {}, access: { scope: "read" } });
    expect(notifications(container).closest("fieldset[disabled]")).toBeNull();
    expect(container.querySelector('[data-testid="mcp-url-notes"]')).toBeNull();
    expect(container.querySelector('input[placeholder="STAGEFLOW_CONTROL_TOKEN"]')).not.toBeNull();
  });

  it("drops the MCP section for a read caller of a managed Host", async () => {
    const info = { profile: {}, managed: true, access: { scope: "read" as const } };
    const container = await render(settings, info);
    expect(container.textContent).not.toContain("MCP server");
    expect(hiddenSettingsSections({ ...BASE, ...info }).has("mcp")).toBe(true);
    expect(hiddenSettingsSections({ ...BASE, ...info, access: { scope: "drive" } }).has("mcp")).toBe(false);
  });

  it("leaves Settings as it was without a profile", async () => {
    const container = await render(settings, { access: { scope: "read" } });
    expect(notifications(container).closest("fieldset[disabled]")).not.toBeNull();
    expect(container.querySelector('[data-testid="mcp-url-notes"]')).not.toBeNull();
  });
});

describe("the MCP address in Settings", () => {
  it("is the profile's mcpUrl", async () => {
    const container = await render(settings, { profile: { mcpUrl: "https://mcp.example.com/a/mcp" }, publicUrl: "https://other.example.com" });
    expect(container.textContent).toContain("https://mcp.example.com/a/mcp");
    expect(container.textContent).not.toContain("other.example.com");
  });

  it("takes the chosen toolsets on the given address", () => {
    const location = { hostname: "x", port: "", protocol: "https:" };
    const url = (mcpUrl: string, toolsets: string[]) => mcpEndpointUrl(location, { mcpUrl, toolsets, viteDev: true });
    expect(url("https://example.com/mcp", [])).toBe("https://example.com/mcp");
    expect(url("https://example.com/mcp", ["runs", "agents"])).toBe("https://example.com/mcp?toolsets=agents,runs");
    expect(url("https://example.com/mcp?w=1", ["runs"])).toBe("https://example.com/mcp?w=1&toolsets=runs");
    expect(url("https://example.com/mcp?toolsets=all", ["runs"])).toBe("https://example.com/mcp?toolsets=runs");
    expect(url("https://example.com/mcp?toolsets=all&w=1", ["runs"])).toBe("https://example.com/mcp?w=1&toolsets=runs");
  });
});
