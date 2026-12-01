import { describe, expect, it } from "vitest";
import { missingToolMessage, missingToolSummary } from "../src/preflight/toolHints.js";

describe("missing tool hints", () => {
  it("tells the operator how to install agent-browser", () => {
    expect(missingToolMessage("agent-browser")).toBe(
      "agent-browser is not installed. Install it with: npm i -g agent-browser && agent-browser install",
    );
  });

  it("has no hint for a tool Stageflow cannot install for the operator", () => {
    expect(missingToolMessage("jq")).toBeUndefined();
  });

  it("summarizes only missing tools that have a hint", () => {
    const summary = missingToolSummary([
      { kind: "toolchain", status: "missing_tool", tool: "agent-browser" },
      { kind: "toolchain", status: "missing_tool", tool: "jq" },
      { kind: "toolchain", status: "ok", tool: "node" },
    ]);
    expect(summary).toBe("agent-browser is not installed. Install it with: npm i -g agent-browser && agent-browser install");
    expect(missingToolSummary([{ kind: "toolchain", status: "ok", tool: "node" }])).toBeUndefined();
  });
});
