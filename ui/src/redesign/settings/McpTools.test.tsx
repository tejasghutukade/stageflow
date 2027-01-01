// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpToolInfo } from "../../api";
import { McpTools } from "./McpTools";
import type { ProjectMcpApi } from "./mcpApi";

const TOOLS: McpToolInfo[] = [
  { name: "read", tool: "read", state: "ask" },
  { name: "drop", tool: "drop", state: "off", needsApproval: "new" },
];

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
});

async function render(setTools: ProjectMcpApi["setTools"]) {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(McpTools, { name: "srv", api: { tools: async () => ({ name: "srv", tools: TOOLS }), setTools } }));
  });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label)!;
  return { container, button };
}

describe("McpTools", () => {
  it("shows which tools need approval and saves a setting", async () => {
    const setTools = vi.fn(async () => ({ name: "srv", tools: [{ name: "drop", tool: "drop", state: "off" as const }] }));
    const { container, button } = await render(setTools);
    expect(container.textContent).toContain("Needs approval: new tool");
    expect(button("Ask read").getAttribute("aria-pressed")).toBe("true");
    // A tool that needs approval has no setting yet, so Off is a choice to make.
    expect(button("Off drop").getAttribute("aria-pressed")).toBe("false");
    await act(async () => button("Off drop").click());
    expect(setTools).toHaveBeenCalledWith("srv", { drop: "off" });
    expect(container.textContent).not.toContain("Needs approval");
    expect(button("Off drop").getAttribute("aria-pressed")).toBe("true");
  });

  it("allows every tool at once", async () => {
    const setTools = vi.fn(async () => ({ name: "srv", tools: TOOLS }));
    const { button } = await render(setTools);
    await act(async () => button("Allow all").click());
    expect(setTools).toHaveBeenCalledWith("srv", { read: "allow", drop: "allow" });
  });
});
