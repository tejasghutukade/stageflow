// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunCatalog } from "../catalog/runCatalog";
import { RunCatalogProvider } from "../catalog/useRunCatalog";
import { setHostInfoForTests } from "../hostInfo";
import { SettingsPage } from "./SettingsPage";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

describe("Settings below manage", () => {
  it("still lets a read token be replaced", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    setHostInfoForTests({ hosted: false, managed: false, publicUrl: null, publicChatUrl: null, capabilities: [], access: { scope: "read" } });
    const catalog = createRunCatalog({
      source: { readListing: async () => ({ runs: [] }), readCapacity: async () => { throw new Error("down"); } },
      intervalMs: 60_000,
    });
    const container = document.createElement("div");
    root = createRoot(container);
    const page = createElement(SettingsPage, { notifyPreference: "off", onNotifyChange: () => undefined });
    await act(async () => root?.render(createElement(RunCatalogProvider, { catalog, children: page })));
    const token = container.querySelector('input[placeholder="STAGEFLOW_CONTROL_TOKEN"]');
    expect(token).not.toBeNull();
    expect(token!.closest("fieldset[disabled]")).toBeNull();
    expect(container.querySelector("fieldset[disabled]")).not.toBeNull();
    expect(container.textContent!.match(/needs the manage scope/g)).toHaveLength(1);
  });
});
