import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ASK_OPERATOR_TEXT, ControlTokenInstructions } from "./ControlTokenGate";

describe("ControlTokenInstructions", () => {
  it("renders cat <path> when the hint names a file", () => {
    const html = renderToStaticMarkup(
      createElement(ControlTokenInstructions, {
        hint: { tokenFile: "/data/control-token" },
      }),
    );
    expect(html).toContain("cat /data/control-token");
    expect(html).not.toContain("docker logs");
  });

  it("says the operator set the token when it came from the environment", () => {
    const html = renderToStaticMarkup(
      createElement(ControlTokenInstructions, { hint: { tokenFile: null, source: "env" } }),
    );
    expect(html).toContain("STAGEFLOW_CONTROL_TOKEN");
    expect(html).toContain(ASK_OPERATOR_TEXT);
    expect(html).not.toContain("cat ");
    expect(html).not.toContain("control-token");
  });

  it("only asks for the operator when an embedder gave the Host its tokens", () => {
    const html = renderToStaticMarkup(
      createElement(ControlTokenInstructions, { hint: { tokenFile: null, source: "operator" } }),
    );
    expect(html).toContain(ASK_OPERATOR_TEXT);
    expect(html).not.toContain("control-token");
    expect(html).not.toContain("STAGEFLOW_CONTROL_TOKEN");
  });

  it("asks for the operator first and keeps the data-directory note when the Host names no source", () => {
    const html = renderToStaticMarkup(
      createElement(ControlTokenInstructions, { hint: { tokenFile: null } }),
    );
    expect(html).toContain(ASK_OPERATOR_TEXT);
    expect(html).toContain("If you started this Host yourself");
  });

  it("renders the fallback when the hint is null", () => {
    const html = renderToStaticMarkup(
      createElement(ControlTokenInstructions, { hint: null }),
    );
    expect(html).toContain("docker exec &lt;container&gt; cat /data/control-token");
    expect(html).toContain("~/.stageflow");
    expect(html).not.toContain("docker logs");
  });
});
