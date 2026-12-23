// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunCatalog } from "../../catalog/runCatalog";
import { RunCatalogProvider } from "../../catalog/useRunCatalog";
import { setHostInfoForTests, type HostCapability } from "../../hostInfo";
import { ProviderConnectPage } from "../../pages/ProviderConnectPage";
import { SettingsPage } from "../../pages/SettingsPage";
import { PROVIDER_SETUP_BY_HOST_TEXT } from "./ProviderSetupByHost";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

async function renderSettings(capabilities: HostCapability[]): Promise<HTMLDivElement> {
  setHostInfoForTests({ hosted: true, managed: true, publicUrl: null, publicChatUrl: null, capabilities });
  const catalog = createRunCatalog({
    source: { readListing: async () => ({ runs: [] }), readCapacity: async () => { throw new Error("down"); } },
    intervalMs: 60_000,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const page = createElement(SettingsPage, { notifyPreference: "off", onNotifyChange: () => undefined });
  await act(async () => {
    root?.render(createElement(RunCatalogProvider, { catalog, children: page }));
  });
  return container;
}

describe("Settings: provider setup switched off by the Host", () => {
  it("hides the provider panel and shows one line", async () => {
    const view = await renderSettings([{ id: "provider_setup", available: false, reason: "disabled_by_host" }]);
    expect(view.textContent).toContain(PROVIDER_SETUP_BY_HOST_TEXT);
    expect(view.textContent).not.toContain("Test connections");
  });

  it("keeps the provider panel when the Host offers provider setup", async () => {
    const view = await renderSettings([{ id: "provider_setup", available: true }]);
    expect(view.textContent).not.toContain(PROVIDER_SETUP_BY_HOST_TEXT);
    expect(view.textContent).toContain("Test connections");
  });
});

describe("Settings and the connect page before the Host has said what it offers", () => {
  it("render no provider panel and ask no provider-setup route while /api/host-info is unanswered", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith("/api/host-info")) return new Promise<Response>(() => undefined);
        return Promise.resolve(new Response("{}", { status: 503 }));
      }),
    );
    setHostInfoForTests(null);
    const catalog = createRunCatalog({
      source: { readListing: async () => ({ runs: [] }), readCapacity: async () => { throw new Error("down"); } },
      intervalMs: 60_000,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(RunCatalogProvider, {
          catalog,
          children: [
            createElement(SettingsPage, { key: "settings", notifyPreference: "off", onNotifyChange: () => undefined }),
            createElement(ProviderConnectPage, { key: "connect", onComplete: () => undefined }),
          ],
        }),
      );
    });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(urls).toContain("/api/host-info");
    expect(urls.filter((u) => u.includes("/api/providers/"))).toEqual([]);
    expect(container.textContent).not.toContain("Test connections");
    expect(container.textContent).not.toContain(PROVIDER_SETUP_BY_HOST_TEXT);
  });
});
