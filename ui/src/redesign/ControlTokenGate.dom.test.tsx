// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acknowledgeControlToken, notifyControlTokenRequired } from "../api/controlToken";
import { ASK_OPERATOR_TEXT, ControlTokenGate } from "./ControlTokenGate";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  acknowledgeControlToken();
  vi.unstubAllGlobals();
});

async function renderGate(hint: unknown): Promise<string> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/auth-hint") return Response.json(hint);
      return new Response("{}", { status: 404 });
    }),
  );
  notifyControlTokenRequired();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(ControlTokenGate)));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  return container.textContent ?? "";
}

describe("ControlTokenGate reads the Host's auth hint", () => {
  it("asks for the operator, with no data-directory note, when an embedder gave the Host its tokens", async () => {
    const text = await renderGate({ tokenFile: null, source: "operator" });
    expect(text).toContain(ASK_OPERATOR_TEXT);
    expect(text).not.toContain("If you started this Host yourself");
    expect(text).not.toContain("control-token");
  });

  it("names the file when the Host reports one", async () => {
    const text = await renderGate({ tokenFile: "/data/control-token" });
    expect(text).toContain("cat /data/control-token");
    expect(text).not.toContain(ASK_OPERATOR_TEXT);
  });
});
