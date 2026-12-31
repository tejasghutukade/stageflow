import { validateToolArguments, type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { createEmitStageEnvelopeTool } from "../src/tools/emitStageEnvelope.js";
import { withStrictArguments } from "../src/tools/strictToolArguments.js";

type AnyTool = { name: string; parameters: object; prepareArguments?: (args: unknown) => unknown };

/** What Pi does with a tool call before `execute`. */
function call(tool: AnyTool, args: Record<string, unknown>): unknown {
  const strict = withStrictArguments(tool as never) as unknown as AnyTool;
  const prepared = strict.prepareArguments ? strict.prepareArguments(args) : args;
  return validateToolArguments(strict as unknown as Tool, {
    type: "toolCall",
    id: "c",
    name: tool.name,
    arguments: prepared as never,
  });
}

const payloadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["score"],
  properties: {
    score: { type: "integer", minimum: 1 },
    tags: { type: "array", items: { type: "string" } },
    ok: { type: "boolean" },
    ratio: { type: "number" },
    rows: { type: "array", items: { type: "object", properties: { n: { type: "integer" } } } },
  },
};

const refused: Array<[string, Record<string, unknown>, RegExp]> = [
  ["a fraction for an integer", { score: 1.5 }, /score: expected integer, got number/],
  ["a fraction in text for an integer", { score: "1.5" }, /score: expected integer, got string/],
  ["a single value for an array", { score: 1, tags: "x" }, /tags: expected array, got string/],
  ["empty text for a number in a list", { score: 1, rows: [{ n: "" }] }, /rows\.0\.n: expected integer, got string/],
  ["empty text for a number", { score: 1, ratio: "" }, /ratio: expected integer, got string/],
  ["the text 1 for a boolean", { score: 1, ok: "1" }, /ok: expected boolean, got string/],
  ["a missing required field", {}, /score: missing/],
  ["an unknown field", { score: 1, other: 1 }, /other/],
  ["a value out of range", { score: 0 }, /score/],
];

describe("strict tool arguments", () => {
  const emit = createEmitStageEnvelopeTool({}, payloadSchema) as unknown as AnyTool;
  const envelope = (payload: unknown) => ({ status: "success", summary: "s", artifacts: [], payload });

  it.each(refused)("emit_stage_envelope refuses %s in the payload", (_name, payload, message) => {
    expect(() => call(emit, envelope(payload))).toThrow(message);
  });

  it.each(refused)("a plain JSON Schema tool refuses %s", (_name, args, message) => {
    expect(() => call({ name: "fn", parameters: Type.Unsafe(payloadSchema) }, args)).toThrow(message);
  });

  it("names the tool and shows the model what it sent, in Pi's own format", () => {
    expect(() => call({ name: "fn", parameters: payloadSchema }, { score: 1.5 })).toThrow(
      'Validation failed for tool "fn":\n  - score: expected integer, got number\n\nReceived arguments:\n{\n  "score": 1.5\n}',
    );
  });

  it("still converts a value that has one clear reading", () => {
    expect(call(emit, envelope({ score: "42", ok: "true", tags: [7] }))).toMatchObject({
      payload: { score: 42, ok: true, tags: ["7"] },
    });
  });

  it("drops null for an omitted optional field and never turns null into text", () => {
    const parameters = {
      type: "object",
      required: ["a"],
      properties: { a: { type: "string" }, b: { type: "integer" } },
    };
    expect(call({ name: "fn", parameters }, { a: null, b: null })).toEqual({ a: "" });
  });

  it("reads an empty value as null, and true as a boolean, where the field allows it", () => {
    const parameters = {
      type: "object",
      properties: {
        count: { anyOf: [{ type: "integer" }, { type: "null" }] },
        tags: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
        limit: { type: ["integer", "null"] },
        flag: { anyOf: [{ type: "integer" }, { type: "boolean" }] },
        rows: { type: "array", items: { type: "object", properties: { n: { anyOf: [{ type: "integer" }, { type: "null" }] } } } },
      },
    };
    const tool = { name: "fn", parameters };
    expect(call(tool, { count: "", tags: "", limit: "", flag: "true", rows: [{ n: "" }] })).toEqual({
      count: null,
      tags: null,
      limit: null,
      flag: true,
      rows: [{ n: null }],
    });
    expect(() => call(tool, { count: 1.5 })).toThrow(/count: expected integer, got number/);
    expect(() => call(tool, { tags: "x" })).toThrow(/tags: expected array, got string/);
  });

  it.each<[string, object, unknown, unknown]>([
    ["a fraction as text where the field takes an integer or text", { anyOf: [{ type: "integer" }, { type: "string" }] }, 1.5, "1.5"],
    ["text as a number where the field takes a list or an integer", { anyOf: [{ type: "array", items: { type: "string" } }, { type: "integer" }] }, "1", 1],
    ["zero as null", { anyOf: [{ type: "string", minLength: 5 }, { type: "null" }] }, 0, null],
    ["false as null", { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] }, false, null],
    ["an empty value as null inside allOf", { allOf: [{ anyOf: [{ type: "integer" }, { type: "null" }] }] }, "", null],
    [
      "an empty value as null in a later object branch",
      {
        anyOf: [
          { type: "object", required: ["a"], properties: { a: { type: "integer" } } },
          { type: "object", required: ["b"], properties: { b: { type: ["integer", "null"] } } },
        ],
      },
      { b: "" },
      { b: null },
    ],
    ["the values of a map", { type: "object", additionalProperties: { type: ["integer", "null"] } }, { x: "", y: "2" }, { x: null, y: 2 }],
  ])("reads %s, as Pi did before", (_name, field, given, expected) => {
    const tool = { name: "fn", parameters: { type: "object", required: ["v"], properties: { v: field } } };
    expect(call(tool, { v: given })).toEqual({ v: expected });
  });

  it("refuses a changed value in a map", () => {
    const parameters = { type: "object", additionalProperties: { type: "integer" } };
    expect(() => call({ name: "fn", parameters }, { x: 1.5 })).toThrow(/x: expected integer, got number/);
  });

  it("runs the tool's own prepareArguments first", () => {
    const tool = {
      name: "fn",
      parameters: payloadSchema,
      prepareArguments: (args: unknown) => (args as { wrapped: unknown }).wrapped,
    };
    expect(call(tool, { wrapped: { score: 3 } })).toEqual({ score: 3 });
  });

  it("leaves a tool built entirely with TypeBox alone", () => {
    const tool = { name: "t", parameters: Type.Object({ list: Type.Array(Type.String()) }) };
    expect(withStrictArguments(tool as never)).toBe(tool);
    expect(call(tool, { list: "x" })).toEqual({ list: ["x"] });
  });
});
