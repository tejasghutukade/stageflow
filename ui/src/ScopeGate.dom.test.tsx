// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { setHostInfoForTests, type HostAccess } from "./hostInfo";
import { ScopeGate } from "./ScopeGate";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  setHostInfoForTests(null);
});

async function render(access: HostAccess | undefined, hide = false) {
  setHostInfoForTests({ hosted: false, managed: false, publicUrl: null, publicChatUrl: null, capabilities: [], access });
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root?.render(createElement(ScopeGate, { need: "manage", hide, children: createElement("button", null, "Save") })));
  return container;
}

describe("ScopeGate", () => {
  it("leaves controls alone within the scope, and when the Host reports none", async () => {
    for (const access of [{ scope: "manage" as const }, undefined]) {
      const container = await render(access);
      expect(container.innerHTML).toBe("<button>Save</button>");
      await act(async () => root?.unmount());
    }
  });

  it("disables them below it and names the scope needed", async () => {
    const container = await render({ scope: "drive" });
    expect(container.querySelector("fieldset")?.disabled).toBe(true);
    expect(container.textContent).toContain("needs the manage scope");
  });

  it("can leave them out altogether", async () => {
    const container = await render({ scope: "read" }, true);
    expect(container.querySelector("button")).toBeNull();
  });
});
