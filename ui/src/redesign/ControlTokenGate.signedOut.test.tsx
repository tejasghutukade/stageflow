// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostInfo } from "../hostInfo";

const SIGN_IN = "https://example.com/sign-in";
const BASE: HostInfo = { hosted: true, managed: true, publicUrl: null, publicChatUrl: null, capabilities: [] };

let root: Root;
let container: HTMLDivElement;

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const button = () => container.querySelector("button");

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetModules();
  sessionStorage.clear();
  localStorage.clear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Render the gate against a Host whose `/api/host-info` answers `info`, or refuses when `info` is null. */
async function signedOutOn(info: HostInfo | null): Promise<string[]> {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      if (String(input) === "/api/host-info" && info) return Response.json(info);
      return Response.json({ error: "Unauthorized", code: "owner_required" }, { status: 401 });
    }),
  );
  const { ControlTokenGate } = await import("./ControlTokenGate");
  const { notifyControlTokenRequired } = await import("../api/controlToken");
  await act(async () => root.render(createElement(ControlTokenGate)));
  await settle();
  await act(async () => notifyControlTokenRequired());
  await settle();
  return requests;
}

const withSignIn: HostInfo = { ...BASE, profile: { links: { signIn: SIGN_IN } } };

describe("a 401 on a managed Host with a sign-in link", () => {
  it("shows the signed-out screen with one action, and no token prompt", async () => {
    const requests = await signedOutOn(withSignIn);
    expect(container.textContent).toContain("You're signed out");
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelectorAll("button, a")).toHaveLength(1);
    expect(button()!.textContent).toBe("Sign in");
    expect(requests).not.toContain("/api/auth-hint");
  });

  it("goes to the Host's address and asks to return to this page", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    await signedOutOn(withSignIn);
    window.history.replaceState(null, "", "/#/runs/abc");
    await act(async () => button()!.click());
    const address = new URL(assign.mock.calls[0]![0] as string);
    expect(address.origin + address.pathname).toBe(SIGN_IN);
    expect(address.searchParams.get("return_to")).toBe(window.location.href);
    window.history.replaceState(null, "", "/");
  });

  it("shows the same screen after a reload, when host-info is refused too", async () => {
    await signedOutOn(withSignIn);
    await act(async () => root.unmount());
    vi.resetModules();
    root = createRoot(container);
    await signedOutOn(null);
    expect(container.textContent).toContain("You're signed out");
    expect(container.querySelector("input")).toBeNull();
  });
});

describe("a 401 anywhere else keeps the control-token prompt", () => {
  it.each<[string, HostInfo | null]>([
    ["a local Host", { ...withSignIn, managed: false, hosted: false }],
    ["a managed Host with no sign-in link", { ...BASE, profile: {} }],
    ["a managed Host with no profile", BASE],
    ["a script address", { ...BASE, profile: { links: { signIn: "javascript:alert(1)" } } }],
    ["a Host that never answered host-info", null],
  ])("%s", async (_name, info) => {
    await signedOutOn(info);
    expect(container.textContent).toContain("Control token");
    expect(container.querySelector("input")).not.toBeNull();
    expect(container.textContent).not.toContain("signed out");
  });
});
