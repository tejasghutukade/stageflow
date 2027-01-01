// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { McpSignIn } from "./McpSignIn";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function type(label: string, value: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;

describe("sign-in to a provider that needs a client", () => {
  it("shows the return address, saves the typed client and starts again", async () => {
    const returnAddress = "https://host.example/oauth/return";
    const api = {
      oauthStart: vi
        .fn()
        .mockRejectedValueOnce(new ApiError("Register an app.", 400, "client_required", returnAddress))
        .mockResolvedValue({ name: "d", authorizationUrl: `https://as.example/authorize?redirect_uri=${encodeURIComponent(returnAddress)}` }),
      oauthComplete: vi.fn(),
      oauthStatus: vi.fn().mockResolvedValue({ name: "d", status: "not_authenticated" }),
      getServer: vi.fn().mockResolvedValue({ name: "d", origin: "console", config: { url: "https://d.test/mcp" } }),
      save: vi.fn().mockResolvedValue({ name: "d", secretsStored: [] }),
      setSecret: vi.fn(),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(McpSignIn, { name: "d", api, onDone: () => {}, onCancel: () => {} }));
    });
    expect(document.body.textContent).toContain(`Return address: ${returnAddress}`);

    await type("Client id", "id-1");
    await type("Client secret", "secret-1");
    await act(async () => button("Save and sign in").click());
    expect(api.save).toHaveBeenCalledWith("d", { url: "https://d.test/mcp", oauth: { clientId: "id-1", clientSecret: "secret-1" } });
    expect(api.oauthStart).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("this Host's return address");
  });

  it("says where to put the client for a server from .mcp.json, which cannot be saved here", async () => {
    const returnAddress = "https://host.example/oauth/return";
    const api = {
      oauthStart: vi.fn().mockRejectedValue(new ApiError("Register an app.", 400, "client_required", returnAddress)),
      oauthComplete: vi.fn(),
      oauthStatus: vi.fn(),
      getServer: vi.fn(),
      save: vi.fn(),
      setSecret: vi.fn(),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(McpSignIn, { name: "d", origin: "project", api, onDone: () => {}, onCancel: () => {} }));
    });
    expect(document.body.textContent).toContain(`Return address: ${returnAddress}`);
    expect(document.body.textContent).toContain("oauth.clientId");
    expect(document.querySelector('input[aria-label="Client id"]')).toBeNull();
    expect(button("Save and sign in")).toBeUndefined();
  });
});
