// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setHostInfoForTests, type HostCapability } from "../../hostInfo";
import { notifyProvidersChanged, PROVIDERS_SET_UP_BY_HOST_LABEL, useProviderSummary } from "./useProviderSummary";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const authCalls: string[] = [];

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  authCalls.length = 0;
  notifyProvidersChanged();
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

function Summary() {
  const summary = useProviderSummary();
  return createElement("span", null, `${summary.label}|${summary.connectedCount}`);
}

async function renderSummary(capabilities: HostCapability[]): Promise<string> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/providers")) {
        return Response.json({ authShell: "pi", via: "pi", providers: [{ id: "anthropic", name: "Anthropic" }] });
      }
      authCalls.push(url);
      return Response.json({ code: "capability_disabled", capability: "provider_setup" }, { status: 403 });
    }),
  );
  setHostInfoForTests({ hosted: true, managed: true, publicUrl: null, publicChatUrl: null, capabilities });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(Summary)));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  return container.textContent ?? "";
}

describe("useProviderSummary", () => {
  it("reports Host-supplied providers without asking the refused auth routes", async () => {
    const text = await renderSummary([{ id: "provider_setup", available: false, reason: "disabled_by_host" }]);
    expect(text).toBe(`${PROVIDERS_SET_UP_BY_HOST_LABEL}|1`);
    expect(authCalls).toEqual([]);
  });

  it("checks each provider's auth when the Host offers provider setup", async () => {
    const text = await renderSummary([{ id: "provider_setup", available: true }]);
    expect(text).toBe("No providers|0");
    expect(authCalls).toHaveLength(1);
  });

  it("asks no auth route before the Host has said whether it offers provider setup", async () => {
    let answerHostInfo: (() => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/host-info")) {
          await new Promise<void>((resolve) => {
            answerHostInfo = resolve;
          });
          return Response.json({
            hosted: true,
            managed: true,
            publicUrl: null,
            publicChatUrl: null,
            capabilities: [{ id: "provider_setup", available: false, reason: "disabled_by_host" }],
          });
        }
        if (url.endsWith("/api/providers")) {
          return Response.json({ authShell: "pi", via: "pi", providers: [{ id: "anthropic", name: "Anthropic" }] });
        }
        authCalls.push(url);
        return Response.json({ code: "capability_disabled", capability: "provider_setup" }, { status: 403 });
      }),
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root?.render(createElement(Summary)));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(authCalls).toEqual([]);
    expect(container.textContent).toBe("—|0");
    await act(async () => answerHostInfo?.());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(container.textContent).toBe(`${PROVIDERS_SET_UP_BY_HOST_LABEL}|1`);
    expect(authCalls).toEqual([]);
  });

  it("stops waiting when /api/host-info fails and checks each provider's auth, as a Host that offers provider setup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/host-info")) return Response.json({}, { status: 503 });
        if (url.endsWith("/api/providers")) {
          return Response.json({ authShell: "pi", via: "pi", providers: [{ id: "anthropic", name: "Anthropic" }] });
        }
        authCalls.push(url);
        return Response.json({ provider: { providerId: "anthropic", configured: true } });
      }),
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root?.render(createElement(Summary)));
    for (let i = 0; i < 3; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(authCalls).toEqual(["/api/providers/anthropic/auth"]);
    expect(container.textContent).not.toBe("—|0");
  });
});
