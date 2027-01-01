// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ControlTokenGate keeps what the operator typed", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    store.clear();
    vi.resetModules();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function openGate() {
    const { ControlTokenGate } = await import("./ControlTokenGate");
    const api = await import("../api/controlToken");
    const { setHostInfoForTests } = await import("../hostInfo");
    setHostInfoForTests({ hosted: false, managed: false, publicUrl: null, publicChatUrl: null, capabilities: [] });
    act(() => root.render(createElement(ControlTokenGate)));
    return api;
  }

  it("does not clear the draft when more requests come back 401", async () => {
    const api = await openGate();
    act(() => api.notifyControlTokenRequired());
    const input = container.querySelector("input") as HTMLInputElement;
    act(() => typeInto(input, "pasted-token-value"));
    expect(input.value).toBe("pasted-token-value");

    act(() => api.notifyControlTokenRequired());
    act(() => api.notifyControlTokenRequired());

    expect((container.querySelector("input") as HTMLInputElement).value).toBe("pasted-token-value");
  });

  it("keeps the rejected-token warning when a later 401 arrives", async () => {
    store.set("stageflow.controlToken", "old-token");
    const api = await openGate();
    act(() => api.notifyControlTokenRequired());
    expect(container.textContent).toContain("saved in this browser was rejected");

    act(() => api.notifyControlTokenRequired());

    expect(container.textContent).toContain("saved in this browser was rejected");
  });

  it("keeps a verification error on screen when a later 401 arrives", async () => {
    const api = await openGate();
    act(() => api.notifyControlTokenRequired());
    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain("Paste the Host's control token.");

    act(() => api.notifyControlTokenRequired());

    expect(container.textContent).toContain("Paste the Host's control token.");
  });
});
