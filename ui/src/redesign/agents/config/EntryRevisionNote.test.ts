import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EntryRevisionNote } from "./AgentDefinitionForm";

describe("EntryRevisionNote", () => {
  it("names the channel or revision an entry point pins, and renders nothing without one", () => {
    expect(renderToStaticMarkup(createElement(EntryRevisionNote, { pin: { channel: "stable" } }))).toContain("stable");
    expect(renderToStaticMarkup(createElement(EntryRevisionNote, { pin: { revision: 3 } }))).toContain("revision");
    expect(renderToStaticMarkup(createElement(EntryRevisionNote, { pin: {} }))).toBe("");
  });
});
